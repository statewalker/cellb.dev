import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";
import {
  compatibilityFlagsObject,
  compileCompatibilityFlags,
} from "../src/project/compatibility-flags.js";
import { nodeSpecifierOf, workerdImportMeta } from "../src/project/import-meta.js";
import { cloudflareGlobalOf } from "../src/project/wrangler.js";

// statewalker/cellb.dev#274: how a Worker sees its own flags (`Cloudflare.compatibilityFlags`)
// and its modules' `import.meta`. The compat-cloudflare-flags* and compat-import-meta* scenarios
// compare the same with workerd serve.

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

