// A loaded Worker's prepared code is cached (statewalker/cellb.dev#463): `env.LOADER.get()` of
// code the process, or (from the published package) an earlier process, already prepared skips
// the module analysis and the esbuild bundle that took ~30–60 ms a load, one after another while
// an engine loads its Workers. Code with wasm modules is never written to disk: its module text
// names the process's own table of compiled modules.
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterEach, describe, expect, it } from "vitest";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";
import {
  preparedCache,
  preparedCacheDir,
  preparedCacheKey,
} from "../src/project/prepared-cache.js";

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

describe("preparedCacheKey", () => {
  it("names the main module and every module's text", () => {
    const key = preparedCacheKey("main.js", { "main.js": "a", "b.js": "b" });
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(preparedCacheKey("main.js", { "b.js": "b", "main.js": "a" })).toBe(key);
    expect(preparedCacheKey("b.js", { "main.js": "a", "b.js": "b" })).not.toBe(key);
    expect(preparedCacheKey("main.js", { "main.js": "a", "b.js": "c" })).not.toBe(key);
    // Names and texts cannot run into each other.
    expect(preparedCacheKey("m", { ab: "c" })).not.toBe(preparedCacheKey("m", { a: "bc" }));
  });
});

describe("preparedCache", () => {
  it("keeps prepared code in memory, and on disk when it has a folder", () => {
    const base = temp("cellb-prepared-");
    const dir = join(base, "d");
    const first = preparedCache({ base, dir });
    expect(first.get("k", { disk: true })).toBeUndefined();
    first.put("k", "export default 1;", { disk: true });
    expect(first.get("k", { disk: true })).toBe("export default 1;");
    // Another process: only the disk has it.
    expect(preparedCache({ base, dir }).get("k", { disk: true })).toBe("export default 1;");
    // A temporary file never stays behind (written, then renamed into place).
    expect(readdirSync(dir).filter((f) => !f.endsWith(".js"))).toEqual([]);
  });

  it("writes nothing to disk for code that may not be (wasm), nor without a folder", () => {
    const base = temp("cellb-prepared-");
    const dir = join(base, "d");
    const cache = preparedCache({ base, dir });
    cache.put("w", "export default globalThis.__cellsWasmModules.w1;", { disk: false });
    expect(cache.get("w", { disk: false })).toBeDefined();
    expect(readdirSync(base)).toEqual([]);
    expect(preparedCache({ base, dir }).get("w", { disk: true })).toBeUndefined();
    const memoryOnly = preparedCache({});
    memoryOnly.put("k", "x", { disk: true });
    expect(memoryOnly.get("k", { disk: true })).toBe("x");
  });

  it("holds a bounded number of entries in memory", () => {
    const cache = preparedCache({ entries: 2 });
    cache.put("a", "1", { disk: false });
    cache.put("b", "2", { disk: false });
    cache.get("a", { disk: false }); // used: kept
    cache.put("c", "3", { disk: false });
    expect(cache.get("a", { disk: false })).toBe("1");
    expect(cache.get("b", { disk: false })).toBeUndefined();
    expect(cache.get("c", { disk: false })).toBe("3");
  });

  it("treats an unreadable folder as a miss", () => {
    const base = temp("cellb-prepared-");
    const file = join(base, "not-a-folder");
    writeFileSync(file, "");
    const cache = preparedCache({ base, dir: file });
    cache.put("k", "x", { disk: true }); // cannot write: memory only
    expect(preparedCache({ base, dir: file }).get("k", { disk: true })).toBeUndefined();
  });
});

describe("preparedCacheDir", () => {
  it("is none for cellb's sources, which have no build id", () => {
    expect(preparedCacheDir("", { XDG_CACHE_HOME: "/x" })).toBeUndefined();
  });

  it("is one folder per build of the package, in the user's own cache", () => {
    expect(preparedCacheDir("b1", { XDG_CACHE_HOME: "/c" })).toEqual({
      base: "/c",
      dir: join("/c", "cellb", "prepared", "b1"),
    });
    expect(preparedCacheDir("b2", { XDG_CACHE_HOME: "/c" })?.dir).toBe(
      join("/c", "cellb", "prepared", "b2"),
    );
    expect(preparedCacheDir("b1", { HOME: "/h" })?.base).toBe(join(homedir(), ".cache"));
  });
});

describe("the disk folder of prepared code", () => {
  const skipOnWindows = process.platform === "win32" ? it.skip : it;

  skipOnWindows("is created for this user alone", () => {
    const base = temp("cellb-cache-home-");
    const dir = join(base, "cellb", "prepared", "b1");
    preparedCache({ base, dir }).put("k", "x", { disk: true });
    for (const level of [join(base, "cellb"), join(base, "cellb", "prepared"), dir]) {
      expect(statSync(level).mode & 0o777).toBe(0o700);
    }
    expect(preparedCache({ base, dir }).get("k", { disk: true })).toBe("x");
  });

  it("creates the user's cache home when it is not there yet (a fresh container)", () => {
    const base = join(temp("cellb-no-cache-home-"), "missing", ".cache");
    const dir = join(base, "cellb", "prepared", "b1");
    preparedCache({ base, dir }).put("k", "x", { disk: true });
    expect(preparedCache({ base, dir }).get("k", { disk: true })).toBe("x");
  });

  skipOnWindows("is not used when another user could write to it: code there would run", () => {
    const base = temp("cellb-cache-home-");
    const dir = join(base, "cellb", "prepared", "b1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "k.js"), "planted");
    chmodSync(join(base, "cellb"), 0o777);
    const cache = preparedCache({ base, dir });
    expect(cache.get("k", { disk: true })).toBeUndefined();
    cache.put("j", "x", { disk: true });
    expect(readdirSync(dir)).toEqual(["k.js"]);
  });

  skipOnWindows("is not used through a symbolic link", () => {
    const base = temp("cellb-cache-home-");
    const elsewhere = temp("cellb-elsewhere-");
    mkdirSync(join(elsewhere, "prepared", "b1"), { recursive: true, mode: 0o700 });
    writeFileSync(join(elsewhere, "prepared", "b1", "k.js"), "planted");
    symlinkSync(elsewhere, join(base, "cellb"));
    const dir = join(base, "cellb", "prepared", "b1");
    expect(preparedCache({ base, dir }).get("k", { disk: true })).toBeUndefined();
  });
});

describe("loaded Workers on Node", () => {
  const running: { close(): Promise<void> }[] = [];
  afterEach(async () => {
    for (const r of running.splice(0)) await r.close();
  });

  /** A project whose Worker loads `main` by `id` and calls its `ping()`. */
  async function project(main: string) {
    const dir = temp("cellb-prepared-project-");
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "w",
        main: "index.js",
        compatibility_date: "2026-01-01",
        worker_loaders: [{ binding: "LOADER" }],
      }),
    );
    writeFileSync(
      join(dir, "index.js"),
      `export default { async fetch(request, env) {
  const id = new URL(request.url).searchParams.get("id");
  const w = env.LOADER.get(id, () => ({ compatibilityDate: "2026-01-01", mainModule: "main.js",
    modules: { "main.js": ${JSON.stringify(main)} } }));
  return new Response(await w.getEntrypoint().ping());
} };`,
    );
    const { runtime } = await loadNodeProject(dir, {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
    });
    running.push(runtime);
    return runtime;
  }

  const ping = async (runtime: { fetch(r: Request): Promise<Response> }, id: string) =>
    (await runtime.fetch(new Request(`http://w/?id=${id}`))).text();

  it("prepares the same code once: a second Worker of it, even in another runtime, runs from the cache", async () => {
    const { preparedStats } = await import("../src/project/prepared-cache.js");
    const main = `import { WorkerEntrypoint } from "cloudflare:workers";
export default class extends WorkerEntrypoint { ping() { return "pong ${Math.random()}"; } }`;
    const before = preparedStats();
    const a = await project(main);
    const first = await ping(a, "one");
    expect(first).toMatch(/^pong /);
    expect(preparedStats().prepared).toBe(before.prepared + 1);
    expect(await ping(a, "two")).toBe(first); // another id, the same code: another isolate
    const b = await project(main);
    expect(await ping(b, "one")).toBe(first);
    const after = preparedStats();
    expect(after.prepared).toBe(before.prepared + 1);
    expect(after.cached).toBe(before.cached + 2);
  });

  it("prepares changed code again", async () => {
    const { preparedStats } = await import("../src/project/prepared-cache.js");
    const before = preparedStats().prepared;
    const runtime = await project(`import { WorkerEntrypoint } from "cloudflare:workers";
export default class extends WorkerEntrypoint { ping() { return "v1 ${Math.random()}"; } }`);
    await ping(runtime, "a");
    const other = await project(`import { WorkerEntrypoint } from "cloudflare:workers";
export default class extends WorkerEntrypoint { ping() { return "v2"; } }`);
    expect(await ping(other, "a")).toBe("v2");
    expect(preparedStats().prepared).toBe(before + 2);
  });
});
