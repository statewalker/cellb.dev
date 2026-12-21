import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import {
  cloneValue,
  thrownAcrossRpc,
  workersDOMException,
} from "../src/core/error-serialization.js";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";
import {
  cacheOptionEnabled,
  enhancedErrorSerialization,
  nodeCompatGlobals,
  nodeCompatModules,
} from "../src/project/compat-flags.js";
import { deserialize, serialize } from "../src/v8/serialize.js";

// Errors as workerd serializes them, in the mode a Worker's compatibility settings choose:
// `enhanced_error_serialization` (on from 2026-04-21; `legacy_error_serialization` turns it off)
// or V8's own error encoding (workerd's jsg/ser.c++; statewalker/cellb.dev#350, the scenarios
// error-serialization{,-dated,-enhanced,-legacy}, judged by workerd serve).

class MyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MyError";
  }
}
const same = (v: unknown) => v;
const descriptor = (o: object, k: string) => Object.getOwnPropertyDescriptor(o, k);

describe("P350 enhanced_error_serialization", () => {
  it("is on from 2026-04-21, and either flag decides over the date", () => {
    expect(enhancedErrorSerialization({ compatibility_date: "2026-04-20" })).toBe(false);
    expect(enhancedErrorSerialization({ compatibility_date: "2026-04-21" })).toBe(true);
    expect(enhancedErrorSerialization({})).toBe(false);
    expect(
      enhancedErrorSerialization({
        compatibility_date: "2026-01-01",
        compatibility_flags: ["enhanced_error_serialization"],
      }),
    ).toBe(true);
    expect(
      enhancedErrorSerialization({
        compatibility_date: "2026-12-01",
        compatibility_flags: ["legacy_error_serialization"],
      }),
    ).toBe(false);
  });

  it("legacy: structuredClone keeps the type by name, the message, the stack and the cause", () => {
    const e = Object.assign(new MyError("m"), { code: 1 });
    (e as { cause?: unknown }).cause = new TypeError("inner");
    const c = cloneValue(e, false) as Error & { code?: unknown; cause?: Error };
    expect(Object.getPrototypeOf(c)).toBe(Error.prototype);
    expect([c.name, c.message, c.code, c.stack]).toEqual(["Error", "m", undefined, e.stack]);
    expect(c.cause).toBeInstanceOf(TypeError);
    expect(Object.hasOwn(c, "name")).toBe(false);
  });

  it("enhanced: structuredClone keeps a custom name and every own property, enumerable", () => {
    const e = Object.assign(new MyError("m"), { code: 1 });
    const c = cloneValue(e, true) as Error & { code?: unknown };
    expect(Object.getPrototypeOf(c)).toBe(Error.prototype);
    expect([c.name, c.message, c.code, c.stack]).toEqual(["MyError", "m", 1, e.stack]);
    for (const k of ["name", "code", "stack"]) expect(descriptor(c, k)?.enumerable).toBe(true);
    // An own property no clone can hold refuses the whole value.
    expect(() => cloneValue(Object.assign(new Error("fn"), { fn() {} }), true)).toThrow(
      expect.objectContaining({ name: "DataCloneError" }),
    );
    // A kind workerd does not know by name (WebAssembly's are "Wasm…" there) is an Error.
    const w = cloneValue(new WebAssembly.CompileError("wasm"), true) as Error;
    expect([Object.getPrototypeOf(w), w.name]).toEqual([Error.prototype, "CompileError"]);
    const a = cloneValue(new AggregateError([new Error("inner")], "agg"), true) as AggregateError;
    expect([
      a instanceof AggregateError,
      a.errors.length,
      descriptor(a, "errors")?.enumerable,
    ]).toEqual([true, 1, true]);
  });

  it("a DOMException keeps its name, message and stack; its own properties only when enhanced", () => {
    const d = Object.assign(new DOMException("dom", "NotFoundError"), { extra: "x" });
    for (const enhanced of [false, true]) {
      const c = cloneValue(d, enhanced) as DOMException & { extra?: unknown };
      expect([c.name, c.message, c.code, c.stack]).toEqual(["NotFoundError", "dom", 8, d.stack]);
      expect(descriptor(c, "stack")?.enumerable).toBe(false);
      expect(c.extra).toBe(enhanced ? "x" : undefined);
    }
  });

  it("V8's encoding: host objects 10 and 24 when enhanced, V8's error with its cause otherwise", () => {
    const e = Object.assign(new MyError("m"), { code: 1 });
    const enhanced = deserialize(serialize(e, undefined, { enhancedErrors: true })) as MyError;
    expect([enhanced.name, enhanced.message, (enhanced as { code?: unknown }).code]).toEqual([
      "MyError",
      "m",
      1,
    ]);
    const legacy = deserialize(
      serialize(new RangeError("outer", { cause: new TypeError("inner") })),
    ) as RangeError;
    expect(legacy).toBeInstanceOf(RangeError);
    expect((legacy.cause as Error).message).toBe("inner");
    const d = deserialize(
      serialize(
        Object.assign(new DOMException("dom", "NotFoundError"), { extra: "x" }),
        undefined,
        {
          enhancedErrors: true,
        },
      ),
    ) as DOMException & { extra?: unknown };
    expect([d instanceof DOMException, d.name, d.message, d.extra]).toEqual([
      true,
      "NotFoundError",
      "dom",
      "x",
    ]);
    expect(descriptor(d, "stack")).toMatchObject({ enumerable: false, writable: true });
  });

  it("a thrown error crosses JS RPC as its description (legacy) or as a copy without its stack", () => {
    const thrown = Object.assign(new MyError("m"), { code: 1 });
    const legacy = thrownAcrossRpc(thrown, false, same) as Error & { remote?: unknown };
    expect([legacy.constructor, legacy.message, legacy.remote]).toEqual([
      Error,
      "MyError: m",
      true,
    ]);
    expect(legacy.stack).toBe("Error: MyError: m");
    const enhanced = thrownAcrossRpc(thrown, true, (v) => cloneValue(v, true)) as Error & {
      code?: unknown;
      remote?: unknown;
    };
    expect([enhanced.name, enhanced.message, enhanced.code, enhanced.remote]).toEqual([
      "MyError",
      "m",
      1,
      true,
    ]);
    const typed = thrownAcrossRpc(new TypeError("t"), false, same) as Error;
    expect([typed.constructor, typed.message]).toEqual([TypeError, "t"]);
    const value = thrownAcrossRpc("boom", true, same) as Error;
    expect([value.constructor, value.message]).toEqual([Error, "boom"]);
  });

  it("Worker code's DOMException captures a stack where the realm's captures none", () => {
    expect(workersDOMException(DOMException)).toBe(DOMException); // Node's has one
    // A browser's (Chromium's) captures none.
    function Stackless(this: { message: string }, message = "") {
      this.message = message;
    }
    Stackless.prototype = Object.create(Error.prototype);
    const Workers = workersDOMException(
      Stackless as unknown as typeof DOMException,
    ) as unknown as new (
      m: string,
    ) => Error;
    function atOrigin() {
      return new Workers("x");
    }
    const e = atOrigin();
    expect(e).toBeInstanceOf(Workers);
    expect(e).toBeInstanceOf(Stackless);
    expect(e.stack?.split("\n")[1]).toContain("atOrigin");
    expect(descriptor(e, "stack")).toMatchObject({ enumerable: false });
  });
});

/** A project's answer to one request: `index` as its main module, with these settings. */
async function run(index: string, config: Record<string, unknown>): Promise<unknown> {
  const dir = mkdtempSync(join(tmpdir(), "error-serialization-"));
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({ name: "s", main: "index.js", compatibility_date: "2026-01-01", ...config }),
  );
  writeFileSync(join(dir, "index.js"), index);
  const { runtime } = await loadNodeProject(dir, {
    openSql: nodeSqliteOpener(),
    files: new MemFilesApi(),
  });
  try {
    return await (await runtime.fetch(new Request("http://s/"))).json();
  } finally {
    await runtime.close();
  }
}

const RPC = `import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
  class MyError extends Error { constructor(m) { super(m); this.name = "MyError"; } }
  const show = (e) => ({ name: e.name, message: e.message, code: e.code ?? null, remote: e.remote ?? null });
  class Target extends RpcTarget {
    fail() { throw Object.assign(new MyError("m"), { code: 1 }); }
  }
  export class Svc extends WorkerEntrypoint {
    fail() { throw Object.assign(new MyError("m"), { code: 1 }); }
    give() { return Object.assign(new MyError("m"), { code: 1 }); }
    take(stream) { return stream.getReader().cancel(new RangeError("stop")); }
    target() { return new Target(); }
  }
  export class Obj extends DurableObject {
    target() { return new Target(); }
  }
  export default { async fetch(req, env, ctx) {
    const thrown = await ctx.exports.Svc.fail().then(() => null, show);
    const result = show(await ctx.exports.Svc.give());
    const canceled = Promise.withResolvers();
    await ctx.exports.Svc.take(new ReadableStream({ cancel: canceled.resolve }));
    const reason = await canceled.promise;
    const target = await (await ctx.exports.Svc.target()).fail().then(() => null, show);
    const obj = env.OBJ.get(env.OBJ.idFromName("o"));
    const objectTarget = await (await obj.target()).fail().then(() => null, (e) => ({
      ...show(e),
      id: e.durableObjectId === obj.id.toString(),
    }));
    return Response.json({
      thrown, result, reason: { name: reason.name, message: reason.message }, target, objectTarget,
    });
  } };`;
const RPC_CONFIG = {
  durable_objects: { bindings: [{ name: "OBJ", class_name: "Obj" }] },
  migrations: [{ tag: "v1", new_sqlite_classes: ["Obj"] }],
};

const LEGACY = {
  thrown: { name: "Error", message: "MyError: m", code: null, remote: true },
  result: { name: "Error", message: "m", code: null, remote: null },
  reason: {
    name: "Error",
    message:
      "ReadableStream sent over RPC was canceled or released by the remote execution context.",
  },
  // An RpcTarget's errors are tunneled too; one a Durable Object sent names it in either mode.
  target: { name: "Error", message: "MyError: m", code: null, remote: true },
  objectTarget: { name: "Error", message: "MyError: m", code: null, remote: true, id: true },
};
const ENHANCED = {
  thrown: { name: "MyError", message: "m", code: 1, remote: true },
  result: { name: "MyError", message: "m", code: 1, remote: null },
  reason: { name: "RangeError", message: "stop" },
  target: { name: "MyError", message: "m", code: 1, remote: true },
  objectTarget: { name: "MyError", message: "m", code: 1, remote: true, id: true },
};

describe("P350 errors across JS RPC, by compatibility date and flag", () => {
  it("legacy before 2026-04-21", async () => {
    expect(await run(RPC, RPC_CONFIG)).toEqual(LEGACY);
  }, 30_000);
  it("enhanced from 2026-04-21", async () => {
    expect(await run(RPC, { ...RPC_CONFIG, compatibility_date: "2026-12-01" })).toEqual(ENHANCED);
  }, 30_000);
  it("enhanced by its flag, legacy by its", async () => {
    expect(
      await run(RPC, { ...RPC_CONFIG, compatibility_flags: ["enhanced_error_serialization"] }),
    ).toEqual(ENHANCED);
    expect(
      await run(RPC, {
        ...RPC_CONFIG,
        compatibility_date: "2026-12-01",
        compatibility_flags: ["legacy_error_serialization"],
      }),
    ).toEqual(LEGACY);
  }, 60_000);
});

describe("P350 Worker Loader: the loaded code's own compatibility settings", () => {
  const LOADER = (date: string, flags: string[]) => `
    export default { async fetch(req, env) {
      const w = env.LOADER.get(${JSON.stringify(date + flags.join())}, () => ({
        compatibilityDate: ${JSON.stringify(date)},
        compatibilityFlags: ${JSON.stringify(flags)},
        mainModule: "main.js",
        modules: { "main.js": \`import { WorkerEntrypoint } from "cloudflare:workers";
          export default class extends WorkerEntrypoint {
            node() { return typeof process !== "undefined"; }
            cache() { try { new Request("https://foo", { cache: "no-store" }); return true; } catch { return false; } }
            fetchCache() { return fetch("https://foo", { cache: "no-store" }).then(() => "fetched", (x) => x.message); }
            fail() { throw Object.assign(new RangeError("r"), { code: 1 }); }
          }\` },
      }));
      const e = w.getEntrypoint();
      const thrown = await e.fail().then(() => null, (x) => ({ name: x.name, code: x.code ?? null }));
      // A fetch that takes \`cache\` would go to the network: asked only where it is refused.
      const cache = await e.cache();
      const fetchCache = cache ? null : await e.fetchCache();
      return Response.json({ node: await e.node(), cache, fetchCache, thrown });
    } };`;
  const config = { worker_loaders: [{ binding: "LOADER" }] };

  it("are compiled as workerd compiles them: dates, implied flags and disable flags", () => {
    const at = (compatibility_date: string, ...compatibility_flags: string[]) => ({
      compatibility_date,
      compatibility_flags,
    });
    // nodejs_compat implies nodejs_compat_v2 (the globals) from 2024-09-23.
    expect(nodeCompatGlobals(at("2024-09-22", "nodejs_compat"))).toBe(false);
    expect(nodeCompatGlobals(at("2024-09-23", "nodejs_compat"))).toBe(true);
    expect(nodeCompatGlobals(at("2025-01-01", "nodejs_compat", "no_nodejs_compat_v2"))).toBe(false);
    expect(nodeCompatModules(at("2025-01-01", "nodejs_compat", "no_nodejs_compat_v2"))).toBe(true);
    // From 2026-08-04 both are on by date: turning the modules off takes both disable flags.
    expect(nodeCompatModules(at("2026-08-04"))).toBe(true);
    expect(nodeCompatModules(at("2026-08-04", "no_nodejs_compat"))).toBe(true);
    expect(nodeCompatModules(at("2026-08-04", "no_nodejs_compat", "no_nodejs_compat_v2"))).toBe(
      false,
    );
    expect(cacheOptionEnabled(at("2024-11-10"))).toBe(false);
    expect(cacheOptionEnabled(at("2024-11-11"))).toBe(true);
    expect(cacheOptionEnabled(at("2025-01-01", "cache_option_disabled"))).toBe(false);
    expect(cacheOptionEnabled(at("2024-01-01", "cache_option_enabled"))).toBe(true);
  });

  it("decide nodejs_compat_v2, cache_option_enabled and enhanced_error_serialization", async () => {
    expect(await run(LOADER("2023-01-01", ["nodejs_compat", "nodejs_compat_v2"]), config)).toEqual({
      node: true,
      cache: false,
      fetchCache: "The 'cache' field on 'RequestInitializerDict' is not implemented.",
      thrown: { name: "RangeError", code: null },
    });
    expect(await run(LOADER("2025-01-01", []), config)).toEqual({
      node: false,
      cache: true,
      fetchCache: null,
      thrown: { name: "RangeError", code: null },
    });
    expect(await run(LOADER("2025-01-01", ["enhanced_error_serialization"]), config)).toEqual({
      node: false,
      cache: true,
      fetchCache: null,
      thrown: { name: "RangeError", code: 1 },
    });
  }, 60_000);

  it("gives a facet of a loaded class the props of getDurableObjectClass()", async () => {
    const out = await run(
      `import { DurableObject } from "cloudflare:workers";
      export class Parent extends DurableObject {
        async props() {
          const w = this.env.LOADER.get("facets", () => ({
            compatibilityDate: "2026-01-01",
            mainModule: "main.js",
            modules: { "main.js": \`import { DurableObject } from "cloudflare:workers";
              export class Child extends DurableObject { props() { return this.ctx.props; } }\` },
          }));
          const cls = w.getDurableObjectClass("Child", { props: { foo: 123 } });
          return this.ctx.facets.get("child", () => ({ class: cls })).props();
        }
      }
      export default { async fetch(req, env, ctx) {
        return Response.json(await ctx.exports.Parent.getByName("p").props());
      } };`,
      {
        ...config,
        durable_objects: { bindings: [{ name: "PARENT", class_name: "Parent" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["Parent"] }],
      },
    );
    expect(out).toEqual({ foo: 123 });
  }, 30_000);
});
