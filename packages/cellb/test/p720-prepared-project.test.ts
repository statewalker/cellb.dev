// A project's bundle kept in a folder (`loadProject`'s `prepared`, `prepareProject`): a start takes
// it instead of bundling a large Worker again, and only while it is what bundling would make
// (statewalker/cellb.dev#720).
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadProject, prepareProject } from "../src/node.js";
import { keepPrepared, loadKey, takePrepared } from "../src/project/prepared-project.js";

const ADD_WASM = readFileSync(resolve(import.meta.dirname, "fixtures/wasm-modules/add.wasm"));
const opened: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const p of opened.splice(0)) await p.close();
});

const temp = () => mkdtempSync(join(tmpdir(), "cellb-p720-"));

/** All that a bundle reaches through the realm or beside itself: `env` of cloudflare:workers, a
 * Durable Object, the Node globals, a computed import(), createRequire(), wasm, text and data. */
const WORKER = `import { DurableObject, env } from "cloudflare:workers";
import { createRequire } from "node:module";
import add from "./add.wasm";
import text from "./note.txt";
import data from "./three.bin";
import { version } from "./version.js";
const name = (n) => "node:" + n;
export class Counter extends DurableObject {
  async next() {
    const n = ((await this.ctx.storage.get("n")) ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    return n;
  }
}
export default {
  async fetch() {
    const path = await import(name("path"));
    return Response.json({
      version,
      who: env.WHO,
      process: typeof process.nextTick,
      joined: path.join("a", "b"),
      base: createRequire("file:///x.js")("node:path").basename("/a/c"),
      sum: new WebAssembly.Instance(add).exports.add(2, 40),
      text,
      data: new Uint8Array(data).length,
      count: await env.COUNTER.get(env.COUNTER.idFromName("a")).next(),
    });
  },
};`;

function project(config: object = {}) {
  const dir = temp();
  // Written a while ago: a bundle is not kept when a file was written in the millisecond it began.
  const write = (path: string, contents: string | Uint8Array) => {
    writeFileSync(join(dir, path), contents);
    const before = Date.now() / 1000 - 10;
    utimesSync(join(dir, path), before, before);
  };
  const configure = (more: object) =>
    write(
      "wrangler.json",
      JSON.stringify({
        name: "kept",
        main: "index.js",
        compatibility_date: "2026-11-01",
        compatibility_flags: ["nodejs_compat"],
        durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["Counter"] }],
        vars: { WHO: "ann" },
        ...more,
      }),
    );
  configure(config);
  write("index.js", WORKER);
  write("version.js", 'export const version = "one";');
  write("add.wasm", ADD_WASM);
  write("note.txt", "a note");
  write("three.bin", new Uint8Array(3));
  return { dir, write, configure, prepared: join(temp(), "kept") };
}

async function answer(dir: string, prepared?: string): Promise<Record<string, unknown>> {
  const p = await loadProject(dir, { prepared });
  opened.push(p);
  const res = await p.fetch(new Request("http://localhost/"));
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

const kept = (folder: string) => readdirSync(folder).filter((f) => f.startsWith("worker-"));

/** Marks the kept bundle, so that an answer tells whether it came from there. */
function mark(folder: string) {
  const file = join(folder, kept(folder)[0]);
  const text = readFileSync(file, "utf8");
  expect(text).toContain('"one"');
  writeFileSync(file, text.replace('"one"', '"kept"'));
}

describe("a prepared project", () => {
  it("runs from the kept bundle as from its sources", async () => {
    const { dir, prepared } = project();
    await prepareProject(dir, { prepared });
    expect(readdirSync(prepared).sort()).toEqual(["prepared.json", ...kept(prepared)]);
    const fromSources = await answer(dir);
    expect(fromSources).toEqual({
      version: "one",
      who: "ann",
      process: "function",
      joined: "a/b",
      base: "c",
      sum: 42,
      text: "a note",
      data: 3,
      count: 1,
    });
    mark(prepared);
    expect(await answer(dir, prepared)).toEqual({ ...fromSources, version: "kept" });
  });

  it("keeps what a load bundled, and prepareProject leaves it", async () => {
    const { dir, prepared } = project();
    expect((await answer(dir, prepared)).version).toBe("one");
    mark(prepared);
    await prepareProject(dir, { prepared });
    expect((await answer(dir, prepared)).version).toBe("kept");
  });

  it("gives each load its own env and objects", async () => {
    const { dir, configure, prepared } = project();
    await prepareProject(dir, { prepared });
    mark(prepared);
    const first = await loadProject(dir, { prepared });
    opened.push(first);
    configure({ vars: { WHO: "bob" } }); // a var is no part of the bundle
    expect(await answer(dir, prepared)).toMatchObject({ version: "kept", who: "bob", count: 1 });
    const res = await first.fetch(new Request("http://localhost/"));
    expect(await res.json()).toMatchObject({ version: "kept", who: "ann", count: 1 });
  });

  it("is made again when a module, a WebAssembly file or a flag changes", async () => {
    const { dir, write, configure, prepared } = project();
    await prepareProject(dir, { prepared });
    mark(prepared);
    write("version.js", 'export const version = "two";');
    expect((await answer(dir, prepared)).version).toBe("two");
    expect(kept(prepared)).toHaveLength(1);

    write("version.js", 'export const version = "one";');
    await prepareProject(dir, { prepared });
    mark(prepared);
    write("three.bin", new Uint8Array(4));
    expect(await answer(dir, prepared)).toMatchObject({ version: "one", data: 4 });

    mark(prepared);
    configure({ compatibility_flags: ["nodejs_compat", "no_websocket_standard_binary_type"] });
    expect((await answer(dir, prepared)).version).toBe("one");
  });

  it("is made again when a package is upgraded", async () => {
    const { dir, write, prepared } = project();
    for (const v of ["1", "2"]) {
      mkdirSync(join(dir, `store/foo${v}`), { recursive: true });
      write(`store/foo${v}/index.js`, `export const version = "foo ${v}";`);
    }
    mkdirSync(join(dir, "node_modules"));
    write("version.js", 'export { version } from "foo";');
    const upgrade = (v: string) => {
      rmSync(join(dir, "node_modules/foo"), { force: true });
      symlinkSync(join(dir, `store/foo${v}`), join(dir, "node_modules/foo"));
      write("pnpm-lock.yaml", `foo: ${v}`);
    };
    upgrade("1");
    await prepareProject(dir, { prepared });
    expect((await answer(dir, prepared)).version).toBe("foo 1");
    upgrade("2"); // the first one's files stay in the store
    expect((await answer(dir, prepared)).version).toBe("foo 2");
  });

  it("holds the files of a module evaluated later, whatever becomes of them", async () => {
    const { dir, write, prepared } = project({ durable_objects: undefined, migrations: undefined });
    write(
      "index.js",
      `export default { fetch: async () => new Response((await import("./later.js")).sum) };`,
    );
    write(
      "later.js",
      `import add from "./add.wasm";
export const sum = String(new WebAssembly.Instance(add).exports.add(2, 40));`,
    );
    for (const kept of [undefined, prepared, prepared]) {
      write("add.wasm", ADD_WASM);
      const p = await loadProject(dir, { prepared: kept });
      opened.push(p);
      rmSync(join(dir, "add.wasm"));
      expect(await (await p.fetch(new Request("http://localhost/"))).text()).toBe("42");
    }
  });

  it("loads from a folder that is damaged, or cannot be written", async () => {
    const { dir, prepared } = project();
    await prepareProject(dir, { prepared });
    writeFileSync(join(prepared, "prepared.json"), "{");
    expect((await answer(dir, prepared)).version).toBe("one");

    const file = join(temp(), "file");
    writeFileSync(file, "");
    expect((await answer(dir, file)).version).toBe("one");
    await expect(prepareProject(dir, { prepared: file })).rejects.toThrow();
  });

  it("is not kept when a module was written while it was bundled", () => {
    const dir = temp();
    const module = join(dir, "a.js");
    const out = join(dir, "out.mjs");
    const folder = join(dir, "kept");
    const key = loadKey("o");
    writeFileSync(module, "1");
    writeFileSync(out, `globalThis.x["${key}"]`);
    const metafile = { inputs: { [module]: { bytes: 1, imports: [] } }, outputs: {} };
    const started = 1_000_000;
    mkdirSync(folder);
    utimesSync(module, started / 1000, started / 1000 + 1);
    const made = { metafile, started, main: module, held: [] };
    keepPrepared(folder, "k", [key], out, { ...made, routed: false });
    expect(readdirSync(folder)).toEqual([]);

    utimesSync(module, started / 1000, started / 1000 - 1);
    keepPrepared(folder, "k", [key], out, { ...made, routed: true });
    const other = loadKey("o");
    expect(takePrepared(folder, "k", [other], out)).toMatchObject({ routed: true });
    expect(readFileSync(out, "utf8")).toBe(`globalThis.x["${other}"]`);
    expect(takePrepared(folder, "another", [other], out)).toBeUndefined();
  });
});
