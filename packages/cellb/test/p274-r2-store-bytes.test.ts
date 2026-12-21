// CellB keeps R2 objects in the files `workerd serve --data-dir` writes, byte for byte
// (statewalker/cellb.dev#274): the same project, the same requests, on the real workerd and on
// CellB, and then the two `r2/` directories compared. What either side draws at random (blob,
// version and upload ids) or reads from the clock (`modified`, `uploaded`) is replaced by what it
// stands for before the comparison; everything else, file names included, must be the same bytes.
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import workerdBinary from "workerd";
import { loadProject } from "../src/node.js";

const bin =
  typeof workerdBinary === "string"
    ? workerdBinary
    : (workerdBinary as unknown as { default: string }).default;
const project = join(__dirname, "fixtures/r2-store");
const steps = ["put", "delete", "multipart"];

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

/** Every file under `dir`, by path relative to it. */
function tree(dir: string, at = ""): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const name of readdirSync(join(dir, at)).sort()) {
    const rel = at ? `${at}/${name}` : name;
    if (statSync(join(dir, rel)).isDirectory()) {
      out.set(`${rel}/`, Buffer.alloc(0));
      for (const [k, v] of tree(dir, rel)) out.set(k, v);
    } else out.set(rel, readFileSync(join(dir, rel)));
  }
  return out;
}

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex").slice(0, 16);

/**
 * The store with its random ids and clock readings named by what they stand for: a blob by its
 * content, an upload by its key, versions and times by placeholders.
 */
function normalized(dir: string): Record<string, string> {
  const files = tree(dir);
  const blobs = new Map<string, string>();
  for (const [path, bytes] of files)
    if (path.startsWith("blobs/") && !path.endsWith("/")) blobs.set(path.slice(6), sha(bytes));
  const uploads = new Map<string, string>();
  for (const [path, bytes] of files)
    if (path.startsWith("uploads/") && !path.endsWith("/"))
      uploads.set(path.slice(8), `upload-of-${JSON.parse(bytes.toString()).key}`);
  const text = (s: string) =>
    s
      .replace(/[0-9a-f]{32}/g, (id) => {
        const b = blobs.get(id);
        if (b) return `blob-${b}`;
        return uploads.get(id) ?? id;
      })
      .replace(/"version":"[0-9a-f]{32}"/g, '"version":"<version>"')
      .replace(/"modified":\d+/g, '"modified":<ms>')
      .replace(/\\"uploaded\\":\d+/g, '\\"uploaded\\":<ms>');
  const out: Record<string, string> = {};
  for (const [path, bytes] of files) {
    const name = text(path);
    out[name] = path.startsWith("blobs/")
      ? `<${bytes.byteLength} bytes>`
      : text(bytes.toString("latin1"));
  }
  return out;
}

let work: string;
let child: ChildProcess | undefined;
let workerd: Record<string, string>;
let cellb: Record<string, string>;

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), "r2-store-"));
  // workerd serve
  const dir = join(work, "project");
  cpSync(project, dir, { recursive: true });
  const port = await freePort();
  child = spawn(
    bin,
    [
      "serve",
      "--experimental",
      join(dir, "wrangler.jsonc"),
      "-s",
      `http=127.0.0.1:${port}`,
      "--data-dir",
      join(work, "wd"),
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH: `${join(__dirname, "../node_modules/.bin")}:${process.env.PATH}`,
      },
    },
  );
  let log = "";
  child.stdout?.on("data", (d) => (log += d));
  child.stderr?.on("data", (d) => (log += d));
  const origin = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try {
      await fetch(`${origin}/ready`);
      break;
    } catch {
      if (i > 300) throw new Error(`workerd serve did not start:\n${log}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  for (const s of steps) {
    const r = await fetch(`${origin}/${s}`);
    expect(`${s}: ${r.status} ${await r.text()}`).toBe(`${s}: 200 ok`);
  }
  child.kill("SIGTERM");
  // CellB
  const loaded = await loadProject(project, { data: join(work, "cellb") });
  try {
    for (const s of steps) {
      const r = await loaded.fetch(new Request(`http://localhost/${s}`));
      expect(`${s}: ${r.status} ${await r.text()}`).toBe(`${s}: 200 ok`);
    }
  } finally {
    await loaded.close();
  }
  workerd = normalized(join(work, "wd/r2"));
  cellb = normalized(join(work, "cellb/files/r2"));
}, 120_000);

afterAll(() => {
  child?.kill("SIGKILL");
  if (work && existsSync(work)) rmSync(work, { recursive: true, force: true });
});

describe("P274 R2 storage: CellB writes what workerd serve writes", () => {
  it("the same files", () => {
    expect(Object.keys(cellb).sort()).toEqual(Object.keys(workerd).sort());
  });
  it("the same object and upload records, byte for byte", () => {
    expect(cellb).toEqual(workerd);
  });
});
