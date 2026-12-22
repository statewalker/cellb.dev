import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { createProjectRuntime } from "../src/index.js";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";
import { createRequirePath } from "../src/node-compat/module.js";
import {
  alwaysOnFlagsOffByDate,
  compatibilityFlagsObject,
  compileCompatibilityFlags,
} from "../src/project/compatibility-flags.js";
import { nodeSpecifierOf, workerdImportMeta } from "../src/project/import-meta.js";
import { cloudflareGlobalOf } from "../src/project/wrangler.js";

// statewalker/cellb.dev#274: how a Worker sees its own flags (`Cloudflare.compatibilityFlags`),
// its modules' `import.meta`, and what CellB reports of a date it cannot honour. The
// compat-cloudflare-flags* and compat-import-meta* scenarios compare the same with workerd serve.

const golden = (name: string) =>
  JSON.parse(
    readFileSync(join(__dirname, `../conformance/golden-workerd-serve/${name}.json`), "utf8"),
  ).transcript[0].body as { names: string[]; on: string[] };

describe("Cloudflare.compatibilityFlags", () => {
  it("holds every enable flag in workerd's order, as booleans compiled from the date and flags", () => {
    for (const [name, date, flags] of [
      ["compat-cloudflare-flags", "2026-12-17", []],
      ["compat-cloudflare-flags-early", "2024-01-01", ["nodejs_compat", "url_original", "rpc"]],
    ] as const) {
      const object = compatibilityFlagsObject(compileCompatibilityFlags(date, [...flags]));
      const { names, on } = golden(name);
      expect(Object.keys(object)).toEqual(names);
      expect(names.filter((n) => object[n])).toEqual(on);
      expect(Object.getPrototypeOf(object)).toBe(null);
      expect(Object.isFrozen(object)).toBe(true);
    }
  });

  it("is workerd's class instance, with its toStringTag by set_tostring_tag", () => {
    const now = cloudflareGlobalOf(compileCompatibilityFlags("2026-12-17", []));
    const early = cloudflareGlobalOf(compileCompatibilityFlags("2022-01-01", []));
    expect(Object.prototype.toString.call(now)).toBe("[object Cloudflare]");
    expect(Object.prototype.toString.call(early)).toBe("[object Object]");
    const Class = Object.getPrototypeOf(now).constructor;
    expect([Class.name, Class.length]).toEqual(["Cloudflare", 0]);
    expect(() => Class()).toThrow(new TypeError("Illegal constructor"));
    expect(() => new Class()).toThrow(new TypeError("Illegal constructor"));
    expect(Object.keys(now)).toEqual(["compatibilityFlags"]);
    // One per Worker.
    expect(cloudflareGlobalOf(compileCompatibilityFlags("2026-12-17", []))).not.toBe(now);
  });

  it("is each project's own, where projects share a realm", async () => {
    const project = (date: string, flags: string[]) => {
      const dir = mkdtempSync(join(tmpdir(), "p274-flags-"));
      writeFileSync(
        join(dir, "worker.js"),
        [
          "export default {",
          "  fetch() {",
          "    const f = Cloudflare.compatibilityFlags;",
          "    return Response.json({ date: f.new_module_registry, flag: f.webcrypto_ed25519_spec_verify, same: globalThis.Cloudflare === Cloudflare });",
          "  },",
          "};",
        ].join("\n"),
      );
      writeFileSync(
        join(dir, "wrangler.json"),
        JSON.stringify({
          name: "p274-flags",
          main: "worker.js",
          compatibility_date: date,
          compatibility_flags: flags,
        }),
      );
      return loadNodeProject(dir, { openSql: nodeSqliteOpener(), files: new MemFilesApi() });
    };
    const a = await project("2026-12-17", []);
    const b = await project("2022-01-01", ["webcrypto_ed25519_spec_verify"]);
    try {
      const ask = async (p: typeof a) =>
        (await p.runtime.fetch(new Request("http://w/"))).json() as Promise<unknown>;
      expect(await ask(a)).toEqual({ date: true, flag: false, same: true });
      expect(await ask(b)).toEqual({ date: false, flag: true, same: true });
      // The realm's own: the last project's loaded.
      const realm = (globalThis as { Cloudflare?: { compatibilityFlags: Record<string, boolean> } })
        .Cloudflare;
      expect(realm?.compatibilityFlags.webcrypto_ed25519_spec_verify).toBe(true);
    } finally {
      await a.runtime.close();
      await b.runtime.close();
    }
  }, 60_000);
});

describe("import.meta", () => {
  const meta = (date: string, flags: string[] = []) => {
    const m = Object.assign(Object.create({ inherited: 1 }), {
      url: "file:///tmp/worker.mjs",
      env: {},
    });
    workerdImportMeta(m, compileCompatibilityFlags(date, flags));
    return m as Record<string, unknown> & { resolve?: (...args: unknown[]) => string };
  };

  it("is workerd's for the new module registry: main, url, filename, dirname, resolve", () => {
    const m = meta("2026-12-17");
    expect(Object.getPrototypeOf(m)).toBe(null);
    expect(Object.keys(m)).toEqual(["main", "url", "filename", "dirname", "resolve"]);
    expect([m.main, m.url, m.filename, m.dirname]).toEqual([
      true,
      "file:///bundle/index.js",
      "/bundle/index.js",
      "/bundle",
    ]);
    const resolve = m.resolve as (...args: unknown[]) => string;
    expect([resolve.name, resolve.length]).toEqual(["", 0]);
    expect(resolve("./a.js")).toBe("file:///bundle/a.js");
    expect(resolve("fs")).toBe("node:fs");
    expect(resolve("sys")).toBe("node:util");
    expect(() => resolve()).toThrow(
      new TypeError("import.meta.resolve requires a specifier argument"),
    );
    expect(() => resolve(Symbol("s"))).toThrow(TypeError);
    expect(() => resolve("http://[::1")).toThrow(
      new TypeError("Invalid module specifier: http://[::1"),
    );
  });

  it("is an empty object with no prototype for the original registry", () => {
    const m = meta("2026-11-16");
    expect(Object.getPrototypeOf(m)).toBe(null);
    expect(Reflect.ownKeys(m)).toEqual([]);
    expect(Object.isExtensible(m)).toBe(true);
  });

  it("maps Node.js built-ins only under nodejs_compat_v2", () => {
    // nodejs_compat implies nodejs_compat_v2 from 2024-09-23 only.
    expect(meta("2022-01-01", ["new_module_registry", "nodejs_compat"]).resolve?.("fs")).toBe(
      "file:///bundle/fs",
    );
    expect(meta("2024-09-23", ["new_module_registry", "nodejs_compat"]).resolve?.("fs")).toBe(
      "node:fs",
    );
    expect(nodeSpecifierOf("node:nope")).toBe("node:nope");
    expect(nodeSpecifierOf("lodash")).toBe(undefined);
  });

  it("follows the realm's in a bundle that needs `require` (nodejs_compat)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p274-meta-"));
    writeFileSync(
      join(dir, "worker.js"),
      [
        'import { createRequire } from "node:module";',
        "const require = createRequire(import.meta.url);",
        "export default {",
        '  fetch() { return Response.json({ url: import.meta.url, path: typeof require("node:path").join }); },',
        "};",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "wrangler.json"),
      JSON.stringify({ name: "p274-meta", main: "worker.js", compatibility_date: "2026-12-17" }),
    );
    const { runtime } = await loadNodeProject(dir, {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
    });
    try {
      expect(await (await runtime.fetch(new Request("http://w/"))).json()).toEqual({
        url: "file:///bundle/index.js",
        path: "function",
      });
    } finally {
      await runtime.close();
    }
  }, 30_000);
});

describe("node:module's createRequire()", () => {
  it("takes a file: URL or an absolute path, else throws workerd's error", () => {
    for (const ok of ["file:///bundle/index.js", "/bundle/index.js", new URL("file:///x.js")])
      expect(createRequirePath(ok)).toBe(String(ok));
    for (const bad of [undefined, "./x.js", "https://example.com/", "it's", "a\"b'c", "a\nb"])
      expect(() => createRequirePath(bad)).toThrow(
        Object.assign(
          new TypeError(
            `The argument 'path' The argument must be a file URL object, a file URL string, or an absolute path string.. Received ${inspect(String(bad))}`,
          ),
          { code: "ERR_INVALID_ARG_VALUE" },
        ),
      );
  });
});

describe("a date CellB cannot honour", () => {
  it("names each flag CellB behaves as on that the date leaves off", () => {
    expect(alwaysOnFlagsOffByDate("2026-01-21", ["nodejs_compat"])).toContainEqual({
      flag: "text_decoder_replace_surrogates",
      from: "2026-02-24",
    });
    expect(alwaysOnFlagsOffByDate("2024-01-01", ["nodejs_compat"])).toContainEqual({
      flag: "nodejs_zlib",
      from: "2024-09-23",
      with: "nodejs_compat",
    });
    // Off by the project's flags, not its date: its disable name is reported itself.
    const named = alwaysOnFlagsOffByDate("2022-01-01", ["url_original"]);
    expect(named.map((f) => f.flag)).not.toContain("url_standard");
    expect(alwaysOnFlagsOffByDate("2022-01-01", []).map((f) => f.flag)).toContain("url_standard");
    // Without nodejs_compat, the Node.js modules it would bring are not there to differ; nor are
    // the Performance classes it implies, which CellB gives by flag (statewalker/cellb.dev#585).
    const early = alwaysOnFlagsOffByDate("2024-01-01", []);
    expect(early.map((f) => f.flag)).not.toContain("nodejs_zlib");
    expect(early.map((f) => f.flag)).not.toContain("enable_global_performance_classes");
    // A flag implied by one a later date turns on: nodejs_compat_v2 named, nodejs_compat by date.
    expect(alwaysOnFlagsOffByDate("2026-08-01", ["nodejs_compat_v2"])).toContainEqual({
      flag: "enable_nodejs_vm_module",
      from: "2026-08-04",
      with: "nodejs_compat",
    });
    // A flag a later date turns on through another one.
    expect(alwaysOnFlagsOffByDate("2025-08-01", ["nodejs_compat"])).toContainEqual({
      flag: "enable_nodejs_http_server_modules",
      from: "2025-09-01",
      with: "enable_nodejs_http_modules",
    });
    // The legacy module registry's flags do nothing under the new one.
    expect(alwaysOnFlagsOffByDate("2022-01-01", []).map((f) => f.flag)).toContain(
      "export_commonjs_default",
    );
    expect(
      alwaysOnFlagsOffByDate("2022-01-01", ["new_module_registry"]).map((f) => f.flag),
    ).not.toContain("export_commonjs_default");
    // A new project: what the release's later flags turn on, and nothing no date does.
    const fresh = alwaysOnFlagsOffByDate("2026-12-17", []);
    expect(fresh).toContainEqual({ flag: "webcrypto_ed25519_spec_verify", from: "2027-01-12" });
    expect(fresh.map((f) => f.flag)).not.toContain("fetch_invalid_response_type_error");
  });

  it("reports them in createProjectRuntime(...).warnings, not as unsupported", async () => {
    const p = createProjectRuntime(
      { compatibility_date: "2026-02-23", compatibility_flags: ["url_original"] },
      { default: {} },
      { openSql: nodeSqliteOpener(), files: new MemFilesApi() },
    );
    try {
      expect(p.unsupported).toContain("compatibility_flags: url_original");
      // The project runs: a host that refuses unsupported configuration (the pack check's
      // consumer) must not refuse every dated project.
      expect(p.warnings).toContain(
        "compatibility_date: text_decoder_replace_surrogates is off until 2026-02-24, but CellB behaves as with it on",
      );
      expect(p.unsupported.filter((u) => u.startsWith("compatibility_date:"))).toEqual([]);
      expect(p.warnings.filter((u) => u.includes("url_standard"))).toEqual([]);
    } finally {
      await p.runtime.close();
    }
    // A project without a date (workerd serve refuses one) is not told about each flag.
    const undated = createProjectRuntime(
      {},
      { default: {} },
      {
        openSql: nodeSqliteOpener(),
        files: new MemFilesApi(),
      },
    );
    try {
      expect(undated.unsupported).toEqual([]);
      expect(undated.warnings).toEqual([]);
    } finally {
      await undated.runtime.close();
    }
  });
});
