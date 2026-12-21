import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { createCellRuntime } from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";
import { worker } from "./fixtures.js";

const newRuntime = (dir?: string) =>
  createCellRuntime({
    worker,
    durableObjects: { COUNTER: { className: "Counter" } },
    openSql: nodeSqliteOpener(dir),
  });

describe("P01 walking skeleton: Request → Worker → DO stub → SQLite → Response", () => {
  it("routes a request through the worker into a named object and its SQL storage", async () => {
    const rt = newRuntime();
    const post = (p: string) => rt.fetch(new Request(`http://cells.local${p}`, { method: "POST" }));
    expect(await (await post("/counter/a/inc")).json()).toEqual({ n: 1 });
    expect(await (await post("/counter/a/inc")).json()).toEqual({ n: 2 });
    const got = await (await rt.fetch(new Request("http://cells.local/counter/a"))).json();
    expect(got).toMatchObject({ n: 2, name: "a" });
    expect(got.id).toMatch(/^[0-9a-f]{64}$/);
  });

  it("isolates objects by name (one SQLite per cell)", async () => {
    const rt = newRuntime();
    await rt.fetch(new Request("http://x/counter/a/inc", { method: "POST" }));
    const b = await (await rt.fetch(new Request("http://x/counter/b"))).json();
    expect(b.n).toBe(0);
  });

  it("supports JS RPC on stubs with structured-clone boundaries", async () => {
    const rt = newRuntime();
    expect(await (await rt.fetch(new Request("http://x/counter/r/rpc/5"))).json()).toEqual({
      n: 5,
    });
    const ns: any = rt.env.COUNTER;
    expect(await ns.getByName("r").value()).toBe(5);
    await expect(ns.getByName("r").nope()).rejects.toThrow(
      'The RPC receiver does not implement the method "nope".',
    ); // workerd's wording
    // stubs must not look like thenables
    expect(typeof ns.getByName("r").then).toBe("undefined");
    // own enumerable keys are id and name only, as in workerd and celld
    expect(Object.keys(ns.getByName("r")).sort()).toEqual(["id", "name"]);
    // two stubs of one object are deep-equal (actor-stub-test)
    expect(isDeepStrictEqual(ns.getByName("r"), ns.get(ns.idFromName("r")))).toBe(true);
  });

  it("RPC arguments and results are copied (no shared references across the stub)", async () => {
    const { probeRuntime } = await import("./helpers.js");
    const stub = probeRuntime().ns.getByName("clone");
    const arg = [1];
    const res = await stub.keep(arg);
    expect(arg).toEqual([1]);
    res.push(7);
    expect(await stub.kept()).toEqual([1, 99]);
  });

  // workerd raises both TypeErrors in the object, whose request tunnels them back as `remote`
  // (worker-entrypoint.c++'s exceptionToPropagate).
  it("an object's fetch() returning a non-Response fails the stub's fetch (workerd)", async () => {
    const rt = createCellRuntime({
      worker: {
        Plain: class {
          fetch = () => ({ not: "a response" });
        },
        Later: class {
          fetch = async () => "a string";
        },
        default: {},
      },
      durableObjects: { PLAIN: { className: "Plain" }, LATER: { className: "Later" } },
      openSql: nodeSqliteOpener(),
    });
    await expect((rt.env.PLAIN as any).getByName("p").fetch("https://x/")).rejects.toThrow(
      Object.assign(new TypeError("Callback returned incorrect type; expected 'Promise'"), {
        remote: true,
      }),
    );
    await expect((rt.env.LATER as any).getByName("p").fetch("https://x/")).rejects.toThrow(
      Object.assign(
        new TypeError("Incorrect type for Promise: the Promise did not resolve to 'Response'."),
        { remote: true },
      ),
    );
  });

  it("a stub's fetch() refuses what workerd's does, and its response headers are immutable", async () => {
    const rt = createCellRuntime({
      worker: {
        Plain: class {
          fetch = () => new Response("ok", { headers: { "x-a": "1" } });
        },
        default: {},
      },
      durableObjects: { PLAIN: { className: "Plain" } },
      openSql: nodeSqliteOpener(),
    });
    const stub = (rt.env.PLAIN as any).getByName("p");
    await expect(stub.fetch("/x")).rejects.toThrow(new TypeError("Invalid URL: /x"));
    await expect(stub.fetch("ftp://x/")).rejects.toThrow(
      new TypeError("Fetch API cannot load: ftp://x/"),
    );
    const res = await stub.fetch("https://x/");
    expect(res.headers.get("x-a")).toBe("1");
    expect(() => res.headers.set("x-b", "2")).toThrow(
      new TypeError("Can't modify immutable headers."),
    );
    expect(await res.text()).toBe("ok");
  });

  it("idFromName is deterministic and namespaced; idFromString round-trips", () => {
    const ns: any = newRuntime().env.COUNTER;
    const a1 = ns.idFromName("a");
    expect(a1.toString()).toBe(ns.idFromName("a").toString());
    expect(a1.toString()).not.toBe(ns.idFromName("b").toString());
    expect(ns.idFromString(a1.toString()).equals(a1)).toBe(true);
    expect(ns.newUniqueId().toString()).not.toBe(ns.newUniqueId().toString());
  });

  it("get() and getByName() validate a retry policy as workerd does", () => {
    const ns: any = newRuntime().env.COUNTER;
    const id = ns.idFromName("a");
    expect(ns.get(id, { retry: { maxRetries: 2, timeoutMs: 1000 } }).name).toBe("a");
    expect(ns.getByName("a", { retry: {} }).name).toBe("a");
    for (const maxRetries of [11, -1, 1.5, Number.NaN])
      expect(() => ns.get(id, { retry: { maxRetries } })).toThrow(
        new RangeError("retry.maxRetries must be an integer between 0 and 10"),
      );
    for (const timeoutMs of [499, 60_001, 1000.5])
      expect(() => ns.getByName("a", { retry: { timeoutMs } })).toThrow(
        new RangeError("retry.timeoutMs must be an integer between 500 and 60000"),
      );
    expect(() => ns.get(id, { retry: { timeoutMs: "1000" } })).toThrow(TypeError);
  });

  it("idFromString of another namespace's id throws workerd's TypeError", async () => {
    const { validateId, idFromName } = await import("../src/core/id.js");
    const other = idFromName("other-ns", "a").toString();
    expect(() => validateId("this-ns", other)).toThrow(
      new TypeError("Durable Object ID is not valid for this namespace."),
    );
  });

  it("state survives eviction when the SQL opener persists (file per cell)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cells-"));
    const rt1 = newRuntime(dir);
    await rt1.fetch(new Request("http://x/counter/p/rpc/7"));
    rt1.evictAll();
    const rt2 = newRuntime(dir);
    expect(await (rt2.env.COUNTER as any).getByName("p").value()).toBe(7);
  });

  it("turns handler exceptions into 500s at the worker boundary", async () => {
    const rt = createCellRuntime({
      worker: {
        default: {
          fetch() {
            throw new Error("boom");
          },
        },
      },
      openSql: nodeSqliteOpener(),
    });
    // As workerd serve: the error is logged, the client gets a bare 500.
    const r = await rt.fetch(new Request("http://x/"));
    expect([r.status, r.headers.get("content-type"), await r.text()]).toEqual([
      500,
      null,
      "Internal Server Error",
    ]);
  });
});
