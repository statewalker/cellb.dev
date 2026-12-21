// A `cellb build` folder's assets carry the ETags `workerd serve` gives on the project's sources
// (statewalker/cellb.dev#274): `"<hash of the path>-<size>-<mtime in ns>"`, the mtime being the
// SOURCE file's. A static host's copy has times of its own, or none over HTTP, so the build
// records each asset's time in cellb.json and every reader serves that one: HTTP (urlReader), a
// FilesApi and Node's disk. A build without the times (an older one) still loads, its ETags as
// before. The last test replays workerd serve's recordings on folders built at the corpus's time.
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { setFixedTimes } from "../conformance/asset-times.js";
import { projectDir } from "../conformance/projects.js";
import {
  alignDocumentedDifferences,
  type Exchange,
  goldenDir,
  runScenario,
  scenarios,
  type Target,
  withContentLength,
} from "../conformance/scenarios.js";
import { workerdAssetEtag } from "../src/bindings/assets.js";
import { buildProject, loadProject } from "../src/node.js";

const CONFORMANCE = join(import.meta.dirname, "../conformance");
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const removed: string[] = [];
const opened: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const p of opened.splice(0)) await p.close();
});
afterAll(() => {
  for (const d of removed) rmSync(d, { recursive: true, force: true });
});

const HOST = "https://static.example/app/";

/** A static host's `fetch`, serving `dir` at HOST: its files, a 404 for anything else, no times. */
const folderFetch =
  (dir: string): typeof fetch =>
  async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    const file = url.startsWith(HOST) && join(dir, decodeURIComponent(url.slice(HOST.length)));
    return file && existsSync(file) && statSync(file).isFile()
      ? new Response(readFileSync(file))
      : new Response(null, { status: 404 });
  };

/** `loadProject` of the folder `dir` served over HTTP: urlReader, through `fetch`. */
async function overHttp(dir: string, options: Parameters<typeof loadProject>[1] = {}) {
  vi.stubGlobal("fetch", folderFetch(dir));
  try {
    return await loadProject(HOST, options);
  } finally {
    vi.unstubAllGlobals();
  }
}

/** A FilesApi holding a copy of the folder `dir`. */
async function inFilesApi(dir: string) {
  const files = new MemFilesApi();
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((n) =>
      statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)],
    );
  for (const f of walk(dir))
    await files.write(`/${relative(dir, f)}`, [new Uint8Array(readFileSync(f))]);
  return files;
}

// The assets, with source times that carry nanoseconds (not whole milliseconds), and the path
// each is requested at.
const ASSETS = [
  { file: "/index.html", at: "/", text: "<h1>home</h1>\n", time: 1_767_225_600.123456 },
  {
    file: "/css/site.css",
    at: "/css/site.css",
    text: "h1 { color: red }\n",
    time: 1_700_000_000.5,
  },
  { file: "/data.bin", at: "/data.bin", text: "0123456789", time: 1_234_567_890.000001 },
];

describe("P274 a `cellb build` folder's asset ETags are workerd serve's on its sources", () => {
  let src: string;
  let out: string;
  /** workerd serve's ETag of each asset of `src`: its path, size and SOURCE mtime in ns. */
  let expected: Record<string, string>;

  beforeAll(async () => {
    src = tmp("cellb-etag-src-");
    out = tmp("cellb-etag-built-");
    removed.push(src, out);
    writeFileSync(
      join(src, "wrangler.jsonc"),
      JSON.stringify({
        name: "built-etags",
        compatibility_date: "2026-01-01",
        assets: { directory: "./public" },
      }),
    );
    expected = {};
    for (const a of ASSETS) {
      const f = join(src, "public", a.file);
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, a.text);
      utimesSync(f, a.time, a.time);
      const { size, mtimeNs } = statSync(f, { bigint: true });
      expected[a.at] = `"${workerdAssetEtag(a.file, Number(size), mtimeNs)}"`;
    }
    await buildProject(src, out);
    // The copies' own times are another's: what a static host would give them.
    for (const a of ASSETS) utimesSync(join(out, "assets", a.file), 1_000_000_000, 1_000_000_000);
  });

  const etags = async (project: { fetch(r: Request): Promise<Response> }) => {
    const got: Record<string, string | null> = {};
    for (const a of ASSETS) {
      const res = await project.fetch(new Request(`http://localhost${a.at}`));
      await res.body?.cancel();
      expect(res.status, a.at).toBe(200);
      got[a.at] = res.headers.get("etag");
    }
    return got;
  };

  test("cellb.json records each asset's mtime in the sources, in ns", () => {
    const manifest = JSON.parse(readFileSync(join(out, "cellb.json"), "utf8"));
    expect(manifest.format).toBe("cellb-build/1");
    expect(manifest.modified).toEqual(
      Object.fromEntries(
        ASSETS.map((a) => [
          a.file,
          String(statSync(join(src, "public", a.file), { bigint: true }).mtimeNs),
        ]),
      ),
    );
  });

  test("the source folder gives workerd serve's ETags (the reference)", async () => {
    const project = await loadProject(src);
    opened.push(project);
    expect(await etags(project)).toEqual(expected);
  });

  test("over HTTP (urlReader: no file times)", async () => {
    const project = await overHttp(out);
    opened.push(project);
    expect(await etags(project)).toEqual(expected);
  });

  test("from a FilesApi (its copies' times, in ms)", async () => {
    const project = await loadProject(await inFilesApi(out));
    opened.push(project);
    expect(await etags(project)).toEqual(expected);
  });

  test("from Node's disk (its copies' times)", async () => {
    const project = await loadProject(out);
    opened.push(project);
    expect(await etags(project)).toEqual(expected);
  });

  test("a build without the times (an older one) still loads, its ETags as before", async () => {
    const old = tmp("cellb-etag-old-");
    removed.push(old);
    cpSync(out, old, { recursive: true, preserveTimestamps: true });
    const manifest = JSON.parse(readFileSync(join(old, "cellb.json"), "utf8"));
    delete manifest.modified;
    writeFileSync(join(old, "cellb.json"), JSON.stringify(manifest));
    // Over HTTP: no time at all, so the SHA-256 of the bytes.
    const http = await overHttp(old);
    opened.push(http);
    expect(Object.values(await etags(http))).toEqual(
      ASSETS.map((a) => `"${createHash("sha256").update(a.text).digest("hex")}"`),
    );
    // On disk: the copies' own times.
    const disk = await loadProject(old);
    opened.push(disk);
    expect(Object.values(await etags(disk))).toEqual(
      ASSETS.map((a) => {
        const { size, mtimeNs } = statSync(join(old, "assets", a.file), { bigint: true });
        return `"${workerdAssetEtag(a.file, Number(size), mtimeNs)}"`;
      }),
    );
  });

  test("a time that is no decimal number of ns refuses the folder", async () => {
    const bad = tmp("cellb-etag-bad-");
    removed.push(bad);
    cpSync(out, bad, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(bad, "cellb.json"), "utf8"));
    manifest.modified["/index.html"] = "soon";
    writeFileSync(join(bad, "cellb.json"), JSON.stringify(manifest));
    await expect(loadProject(bad)).rejects.toThrow(
      'cellb.json: modified["/index.html"] is not a time in ns: "soon"',
    );
  });
});

// workerd serve's recordings (golden-workerd-serve), made with every asset of the project at the
// corpus's one time (asset-times.ts): a folder built from such a copy and loaded over HTTP gives
// the same answers, ETags included, as P73 does from the sources.
describe("P274 a built folder over HTTP answers as workerd serve recorded its sources", () => {
  for (const name of ["static-assets", "assets-api"]) {
    test(name, async () => {
      expect(goldenDir(name)).toBe("golden-workerd-serve");
      const copy = tmp(`cellb-etag-${name}-`);
      const out = tmp(`cellb-etag-${name}-built-`);
      removed.push(copy, out);
      cpSync(projectDir(name), copy, { recursive: true });
      setFixedTimes(copy);
      await buildProject(copy, out);
      const project = await overHttp(out, { format: "workerd" });
      opened.push(project);
      const target = {
        origin: "http://127.0.0.1:18702",
        fetch: async (req: Request) => withContentLength(req, await project.fetch(req)),
      } as Target;
      const { transcript } = JSON.parse(
        readFileSync(join(CONFORMANCE, goldenDir(name), `${name}.json`), "utf8"),
      ) as { transcript: Exchange[] };
      const ours = await runScenario(target, scenarios[name]);
      expect(alignDocumentedDifferences(ours, transcript)).toEqual(transcript);
    });
  }
});
