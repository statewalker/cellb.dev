import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { inIoContext, newIoContext, OTHER_REQUEST_MESSAGE } from "../src/core/io-context.js";
import { AsyncLocalStorage, AsyncResource } from "../src/node-compat/async_hooks.js";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";

// workerd's bind_asynclocalstorage_snapshot_to_request (on from 2025-06-16;
// statewalker/cellb.dev#274): a function `AsyncLocalStorage.snapshot()` or `bind()` returns in a
// request throws workerd's Error when it runs in another one (a stateless request, or another
// Durable Object instance: all of one instance's requests share its I/O context, as a workerd
// actor's). An AsyncResource binds so only when made inside a store, or in a Durable Object's
// event. conformance/projects/als-snapshot* compare the details with `workerd serve`.

const WORKER = `
import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { DurableObject } from "cloudflare:workers";
const als = new AsyncLocalStorage();
const fn = () => "store=" + String(als.getStore());
const bound = {};
function make() {
  const m = { snapshot: AsyncLocalStorage.snapshot(), bind: AsyncLocalStorage.bind(fn) };
  m.resource = new AsyncResource("x").bind(fn);
  als.run("in", () => {
    m.snapshotIn = AsyncLocalStorage.snapshot();
    m.resourceIn = new AsyncResource("x").bind(fn);
    m.staticIn = AsyncResource.bind(fn);
  });
  return m;
}
function call(m) {
  const out = {};
  for (const [k, f] of Object.entries(m)) {
    try {
      out[k] = k.startsWith("snapshot") ? f(fn) : f();
    } catch (e) {
      out[k] = e.constructor.name + ": " + e.message;
    }
  }
  return out;
}
const top = make();
export class Obj extends DurableObject {
  fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/make") bound[url.searchParams.get("id")] = make();
    return Response.json(call(bound[url.searchParams.get("from") ?? url.searchParams.get("id")]));
  }
}
export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/make") bound.stateless = make();
    if (url.pathname === "/top") return Response.json(call(top));
    if (url.searchParams.has("id"))
      return env.OBJ.get(env.OBJ.idFromName(url.searchParams.get("id"))).fetch(request);
    return Response.json(call(bound[url.searchParams.get("from") ?? "stateless"]));
  },
};`;

function project(date: string, flags: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "als-snapshot-"));
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "als",
      main: "index.js",
      compatibility_date: date,
      compatibility_flags: flags,
      durable_objects: { bindings: [{ name: "OBJ", class_name: "Obj" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Obj"] }],
    }),
  );
  writeFileSync(join(dir, "index.js"), WORKER);
  return dir;
}

const THROWS = `Error: ${OTHER_REQUEST_MESSAGE}`;
const RUNS = {
  snapshot: "store=undefined",
  bind: "store=undefined",
  resource: "store=undefined",
  snapshotIn: "store=in",
  resourceIn: "store=in",
  staticIn: "store=in",
};

/** The answers of `paths`, in order. */
async function answers(dir: string, paths: string[]): Promise<unknown[]> {
  const { runtime } = await loadNodeProject(dir, {
    openSql: nodeSqliteOpener(),
    files: new MemFilesApi(),
  });
  try {
    const out: unknown[] = [];
    for (const p of paths) out.push(await (await runtime.fetch(new Request(`http://t${p}`))).json());
    return out;
  } finally {
    await runtime.close();
  }
}

describe("P274 AsyncLocalStorage binds to the request (bind_asynclocalstorage_snapshot_to_request)", () => {
  it("a new project: what a request binds throws in another request, another object", async () => {
    const [made, other, top, objMade, sameObj, otherObj, objFromStateless, statelessFromObj] =
      await answers(project("2026-12-17"), [
        "/make",
        "/use",
        "/top",
        "/make?id=a",
        "/use?id=a",
        "/use?id=b&from=a",
        "/use?id=a&from=stateless",
        "/use?from=a",
      ]);
    expect(made).toEqual(RUNS);
    // A stateless request's root frame holds no request's state: a resource made there runs.
    expect(other).toEqual({
      ...RUNS,
      snapshot: THROWS,
      bind: THROWS,
      snapshotIn: THROWS,
      resourceIn: THROWS,
      staticIn: THROWS,
    });
    expect(top).toEqual(RUNS); // made outside any request: anywhere
    expect(objMade).toEqual(RUNS);
    expect(sameObj).toEqual(RUNS); // the instance's I/O context, request after request
    const all = Object.fromEntries(Object.keys(RUNS).map((k) => [k, THROWS]));
    expect(otherObj).toEqual(all); // an actor's event has a frame: its resources bind too
    expect(objFromStateless).toEqual(other);
    expect(statelessFromObj).toEqual(all);
  }, 30_000);

  it("before 2025-06-16: they run in any request", async () => {
    const out = await answers(project("2025-06-15", ["nodejs_als"]), [
      "/make",
      "/use",
      "/make?id=a",
      "/use?id=b&from=a",
      "/use?from=a",
    ]);
    for (const answer of out) expect(answer).toEqual(RUNS);
  }, 30_000);

  it("the browser polyfill binds its own, by its I/O context's flag", () => {
    const als = new AsyncLocalStorage<string>();
    const fn = () => als.getStore();
    const request = (binds: boolean, actor = false) =>
      newIoContext({ actor, bindsAsyncLocalStorage: binds });
    const a = request(true);
    const b = request(true);
    const made = inIoContext(a, () => ({
      snapshot: AsyncLocalStorage.snapshot(),
      bind: AsyncLocalStorage.bind(fn),
      resource: new AsyncResource("x"),
      inner: als.run("in", () => new AsyncResource("x")),
      staticIn: als.run("in", () => AsyncResource.bind(fn)),
    }));
    const inA = inIoContext(a, () => [
      made.snapshot(fn),
      made.bind(),
      made.inner.runInAsyncScope(fn),
      made.staticIn(),
    ]);
    expect(inA).toEqual([undefined, undefined, "in", "in"]);
    inIoContext(b, () => {
      expect(() => made.snapshot(fn)).toThrow(OTHER_REQUEST_MESSAGE);
      // Checked before the argument, as workerd's.
      expect(() => made.snapshot(42 as never)).toThrow(OTHER_REQUEST_MESSAGE);
      expect(() => made.bind()).toThrow(OTHER_REQUEST_MESSAGE);
      expect(made.resource.bind(fn)()).toBeUndefined(); // no frame when made
      expect(() => made.inner.runInAsyncScope(fn)).toThrow(OTHER_REQUEST_MESSAGE);
      expect(() => made.inner.bind(fn)()).toThrow(OTHER_REQUEST_MESSAGE);
      expect(() => made.staticIn()).toThrow(OTHER_REQUEST_MESSAGE);
    });
    // Outside a known request (a top level), they run.
    expect(made.snapshot(fn)).toBeUndefined();
    expect(() => inIoContext(a, () => made.snapshot(42 as never))).toThrow(
      new TypeError("The first argument must be a function"),
    );
    // A Durable Object's event has a frame: a resource made there binds.
    const actor = request(true, true);
    const resource = inIoContext(actor, () => new AsyncResource("x"));
    expect(() => inIoContext(b, () => resource.runInAsyncScope(fn))).toThrow(
      OTHER_REQUEST_MESSAGE,
    );
    // A Worker without the flag: run anywhere.
    const free = inIoContext(request(false), () => AsyncLocalStorage.snapshot());
    expect(inIoContext(b, () => free(fn))).toBeUndefined();
    expect(new AsyncResource("x").asyncId()).toBe(0);
  });
});
