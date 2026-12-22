import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RpcTarget } from "../src/core/durable-object.js";
import {
  cellsHttpHandler,
  connectRuntime,
  createCellRuntime,
  DurableObject,
  type DurableObjectNamespace,
  linkOverPort,
  remoteRuntime,
  serveRuntime,
} from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";
import { ticksStream, worker } from "./fixtures.js";

const newRuntime = () =>
  createCellRuntime({
    worker,
    durableObjects: { COUNTER: { className: "Counter" } },
    openSql: nodeSqliteOpener(),
  });

describe("P04b cells behind a MessagePort (webrun-rpc + webrun-http-streams)", () => {
  const setup = async () => {
    const { port1, port2 } = new MessageChannel();
    const stop = await serveRuntime(port1 as any, newRuntime());
    const remote = await connectRuntime(port2 as any);
    return {
      remote,
      close: async () => (await remote.close(), await stop(), port1.close(), port2.close()),
    };
  };

  it("ingress: Request → port → worker fetch → DO → Response", async () => {
    const { remote, close } = await setup();
    const post = () =>
      remote.fetch(new Request("http://cells.local/counter/a/inc", { method: "POST" }));
    expect(await (await post()).json()).toEqual({ n: 1 });
    expect(await (await post()).json()).toEqual({ n: 2 });
    close();
  });

  it("bodies, status and headers survive the envelope", async () => {
    const { remote, close } = await setup();
    const bytes = new Uint8Array([0, 1, 2, 255]);
    const r = await remote.fetch(
      new Request("http://x/echo", {
        method: "PUT",
        body: bytes,
        headers: { "x-test": "hi", "content-type": "application/octet-stream" },
      }),
    );
    expect(r.status).toBe(201);
    expect(r.headers.get("x-echo")).toBe("hi");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(bytes);
    close();
  });

  it("remote stubs: RPC and fetch, idFromName computed locally matches the host, ctx.id.name kept", async () => {
    const { remote, close } = await setup();
    const local = newRuntime();
    const ns = remote.env.COUNTER;
    expect(ns.idFromName("z").toString()).toBe(
      (local.env.COUNTER as any).idFromName("z").toString(),
    );
    expect(await ns.getByName("z").increment(4)).toBe(4);
    const viaFetch = await (await ns.getByName("z").fetch("http://x/")).json();
    expect(viaFetch).toMatchObject({ n: 4, name: "z" });
    const byId = ns.get(ns.idFromString(ns.idFromName("z").toString()));
    expect(await byId.value()).toBe(4);
    close();
  });

  it("streams response bodies chunk by chunk (SSE from a Durable Object)", async () => {
    const { remote, close } = await setup();
    // The producer holds its last event until this reader has the first (or 10 s have passed,
    // so that a body buffered to its end still arrives, too late): chunk by chunk is an order of
    // events, which no load can change, where their spacing in time is not.
    let firstRead!: () => void;
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    ticksStream.written = 0;
    ticksStream.holdLast = Promise.race([
      new Promise<void>((r) => (firstRead = r)),
      new Promise((r) => (giveUp = setTimeout(r, 10_000))),
    ]);
    try {
      const res = await remote.env.COUNTER.getByName("s").fetch("http://x/ticks");
      expect(res.headers.get("content-type")).toBe("text/event-stream");
      // As on a loaded machine: the reader falls behind the producer for a while.
      const stall = Date.now() + 50;
      while (Date.now() < stall);
      // How many events the producer had written when each chunk arrived.
      const writtenAtArrival: number[] = [];
      let text = "";
      for await (const chunk of res.body as any) {
        writtenAtArrival.push(ticksStream.written);
        text += new TextDecoder().decode(chunk);
        firstRead();
      }
      expect(text).toBe("data: 0\n\ndata: 1\n\ndata: 2\n\n");
      // the first event arrived before the producer wrote the last one: not buffered to the end
      expect(writtenAtArrival[0]).toBeLessThan(3);
    } finally {
      clearTimeout(giveUp);
      ticksStream.holdLast = undefined;
      await close();
    }
  });

  it("the DO sees the original URL (scheme, host, query) and no control headers", async () => {
    const { remote, close } = await setup();
    const j = await (
      await remote.env.COUNTER.getByName("w").fetch("https://app.example:8443/a/whoami?q=1")
    ).json();
    expect(j).toEqual({ url: "https://app.example:8443/a/whoami?q=1", internal: [] });
    await close();
  });

  it("the same HTTP surface works with no transport at all (handler as `send`)", async () => {
    const rt = newRuntime();
    const remote = await remoteRuntime(cellsHttpHandler(rt));
    expect(await remote.env.COUNTER.getByName("h").increment(2)).toBe(2);
    expect(await (await remote.fetch(new Request("http://x/counter/h"))).json()).toMatchObject({
      n: 2,
    });
  });

  it("RPC values keep structured-clone types (Date, Map) across the link", async () => {
    const rt = createCellRuntime({
      worker: {
        default: {},
        Echo: class {
          echo(v: unknown) {
            return v;
          }
        },
      },
      durableObjects: { ECHO: { className: "Echo" } },
      openSql: nodeSqliteOpener(),
    });
    const remote = await remoteRuntime(cellsHttpHandler(rt));
    const v = { d: new Date(5), m: new Map([["k", 1n]]) };
    expect(await remote.env.ECHO.getByName("e").echo(v)).toEqual(v);
  });

  it("stubs, functions and RpcTargets do not cross the link: DataCloneError, both ways", async () => {
    const rt = createCellRuntime({
      worker: {
        default: {},
        Echo: class {
          echo(v: unknown) {
            return v;
          }
          target() {
            return new RpcTarget();
          }
        },
      },
      durableObjects: { ECHO: { className: "Echo" } },
      openSql: nodeSqliteOpener(),
    });
    const remote = await remoteRuntime(cellsHttpHandler(rt));
    const stub = remote.env.ECHO.getByName("e");
    const refused = { name: "DataCloneError" };
    await expect(stub.echo(() => 1)).rejects.toMatchObject(refused);
    await expect(stub.echo({ t: new RpcTarget() })).rejects.toMatchObject(refused);
    await expect(stub.echo([remote.env.ECHO.getByName("x")])).rejects.toMatchObject(refused);
    await expect(stub.target()).rejects.toMatchObject(refused);
  });

  it("errors cross the port with their message", async () => {
    const { remote, close } = await setup();
    await expect(remote.env.COUNTER.getByName("e").nope()).rejects.toThrow(
      'The RPC receiver does not implement the method "nope".',
    ); // workerd's wording
    close();
  });

  it("input gate still holds when calls arrive over the port", async () => {
    const { remote, close } = await setup();
    const stub = remote.env.COUNTER.getByName("c");
    const results = await Promise.all(Array.from({ length: 30 }, () => stub.increment(1)));
    expect(new Set(results).size).toBe(30);
    close();
  });
});

describe("P04b cells in a separate thread (stand-in for the browser Dedicated Worker)", () => {
  let bundle = "";
  const dir = mkdtempSync(join(tmpdir(), "cells-w-"));
  beforeAll(async () => {
    bundle = join(dir, "cell-worker.mjs");
    await build({
      entryPoints: [join(__dirname, "cell-worker.entry.ts")],
      outfile: bundle,
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22",
      banner: {
        js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
      },
      logLevel: "silent",
    });
  });
  const workers: Worker[] = [];
  afterAll(async () => {
    for (const w of workers) await w.terminate();
  });

  const spawn = async () => {
    const { port1, port2 } = new MessageChannel();
    const w = new Worker(bundle, {
      workerData: { port: port2, dir },
      transferList: [port2 as any],
    });
    workers.push(w);
    await new Promise((r) => w.once("message", r));
    const remote = await connectRuntime(port1 as any);
    return { w, remote, port1 };
  };

  it("serves concurrent ingress from another thread, and state survives a worker restart", async () => {
    const a = await spawn();
    const res = await Promise.all(
      Array.from({ length: 20 }, () =>
        a.remote
          .fetch(new Request("http://x/counter/t/inc", { method: "POST" }))
          .then((r) => r.json()),
      ),
    );
    expect(res.map((r) => r.n).sort((x, y) => x - y)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
    a.port1.close();
    await a.w.terminate(); // "tab closed" — no graceful shutdown

    const b = await spawn();
    expect(await b.remote.env.COUNTER.getByName("t").value()).toBe(20);
    b.port1.close();
  });
});

describe("P04 a routed object behaves as a local one", () => {
  class Slow extends DurableObject {
    async fetch() {
      await new Promise((r) => setTimeout(r, 30));
      return new Response("done");
    }
  }
  const runtime = (route?: Parameters<typeof createCellRuntime>[0]["route"]) =>
    createCellRuntime({
      worker: { Slow, default: {} },
      durableObjects: { SLOW: { className: "Slow" } },
      openSql: nodeSqliteOpener(),
      route,
    });

  // workerd's Fetcher: aborted before the call, it rejects with the signal's reason; aborted while
  // it waits, with the reason as it crosses back from a kj exception (a copy). The object still
  // runs its fetch(), locally as over a port.
  it("an aborted caller rejects stub.fetch() as on workerd, locally or over a port", async () => {
    const host = runtime();
    const { port1, port2 } = new MessageChannel();
    const stop = await serveRuntime(port1 as any, host);
    const link = await linkOverPort(port2 as any);
    const front = runtime(() => link.send); // every cell lives on `host`
    for (const rt of [host, front]) {
      const stub = (rt.env.SLOW as DurableObjectNamespace).getByName("a");
      const before = new AbortController();
      before.abort("gone");
      await expect(stub.fetch("http://x/", { signal: before.signal })).rejects.toBe("gone");
      const waiting = new AbortController();
      const reason = new RangeError("late");
      const res = stub.fetch(new Request("http://x/", { signal: waiting.signal }));
      waiting.abort(reason);
      const e = await res.then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(e).not.toBe(reason);
      expect(e).toBeInstanceOf(RangeError);
      expect((e as Error).message).toBe("late");
      expect(await (await stub.fetch("http://x/")).text()).toBe("done");
    }
    await link.close();
    await stop();
    port1.close();
    port2.close();
    await Promise.all([host.close(), front.close()]);
  });
});
