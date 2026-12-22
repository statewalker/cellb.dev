import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  CellsResponse,
  celldBucket,
  createCellRuntime,
  DurableObject,
  memoryObjectStore,
  WebSocketPair,
} from "../src/index.js";
import { celldPeers, nodeSqliteOpener, startCelldPeerServer, startFleetNode } from "../src/node.js";

// statewalker/cellb.dev#599: how `cellb serve` passes a WebSocket's close between its client and
// the Worker's end, as `workerd serve` 1.20261217.1 does (probed with a `ws` client): an end its
// listener failed drops the client's connection (1006, no close frame); a `close()` without a
// code sends a close frame without one (1005); the client's own close, or its dropped
// connection, reaches the Worker's end as it came.

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "cellb-serve-close-"));
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({ name: "serve-close", main: "index.js", compatibility_date: "2026-12-17" }),
  );
  writeFileSync(
    join(dir, "index.js"),
    `const log = [];
    addEventListener("error", (e) => e.preventDefault());
    export default {
      fetch(request) {
        if (new URL(request.url).pathname === "/log") return Response.json(log.splice(0));
        const [client, server] = Object.values(new WebSocketPair());
        server.accept();
        server.addEventListener("message", (e) => {
          if (e.data === "boom") throw new Error("boom in a listener");
          if (e.data === "close-nocode") return server.close();
          if (e.data === "close-4001") return server.close(4001, "four");
          if (e.data === "close-1001") return server.close(1001, "going");
          if (e.data === "close-1011") return server.close(1011, "eleven");
          if (e.data === "close-2000") return server.close(2000, "two");
          server.send("echo " + e.data);
        });
        server.addEventListener("close", (e) =>
          log.push(\`close \${e.code} [\${e.reason}] \${e.wasClean}\`),
        );
        return new Response(null, { status: 101, webSocket: client });
      },
    };`,
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Opens a socket, sends "hi" then `act`s on it: the close code and reason the client sees. */
function session(url: string, act: (ws: WebSocket) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("error", reject);
    ws.once("open", () => ws.send("hi"));
    ws.once("message", () => act(ws));
    ws.once("close", (code, reason) => resolve(`${code} [${reason}]`));
  });
}

describe("P599 cellb serve passes a WebSocket's close as workerd serve does", () => {
  for (const format of ["celld", "workerd"] as const)
    it(`${format} format`, async () => {
      const node = await startFleetNode({
        dir,
        store: memoryObjectStore(),
        node: format === "workerd" ? "a".repeat(32) : "a",
        listen: "127.0.0.1:0",
        format,
        clusterKey: format === "workerd" ? "k".repeat(64) : undefined,
      });
      const url = `${node.url.replace("http", "ws")}/`;
      const workerSaw = async () => {
        // The Worker's close event comes once the bridge passed the client's on.
        await new Promise((r) => setTimeout(r, 300));
        return (await (await fetch(`${node.url}/log`)).json()) as string[];
      };
      try {
        // The Worker's end closes, or its listener fails it: what the client sees.
        expect(await session(url, (ws) => ws.send("boom"))).toBe("1006 []");
        expect(await session(url, (ws) => ws.send("close-nocode"))).toBe("1005 []");
        expect(await session(url, (ws) => ws.send("close-4001"))).toBe("4001 [four]");
        // Codes the standard close() refuses an application, which a Worker's end sends.
        expect(await session(url, (ws) => ws.send("close-1001"))).toBe("1001 [going]");
        expect(await session(url, (ws) => ws.send("close-1011"))).toBe("1011 [eleven]");
        // A code RFC 6455 reserves: workerd sends it, and the client fails the connection on it
        // (`ws`: "invalid status code 2000", then close 1006).
        expect(await session(url, (ws) => ws.send("close-2000"))).toBe("1006 []");
        await workerSaw();
        // The client closes, or its connection drops: what the Worker's end sees.
        expect(await session(url, (ws) => ws.close())).toBe("1005 []");
        expect(await workerSaw()).toEqual(["close 1005 [] true"]);
        expect(await session(url, (ws) => ws.close(4002, "client four"))).toBe(
          "4002 [client four]",
        );
        expect(await workerSaw()).toEqual(["close 4002 [client four] true"]);
        expect(await session(url, (ws) => ws.close(1001, "client"))).toBe("1001 [client]");
        expect(await workerSaw()).toEqual(["close 1001 [client] true"]);
        expect(await session(url, (ws) => ws.close(1011, "client"))).toBe("1011 [client]");
        expect(await workerSaw()).toEqual(["close 1011 [client] true"]);
        expect(await session(url, (ws) => ws.terminate())).toBe("1006 []");
        expect(await workerSaw()).toEqual([
          "close 1006 [WebSocket disconnected without sending Close frame.] false",
        ]);
      } finally {
        await node.close();
      }
    }, 30_000);
});

// The same across celld's peer tunnel: a caller's WebSocket to an object another node owns.
// workerd 1.20261217.1, a Worker's stub.fetch() upgrade to a Durable Object (probed with
// `workerd serve`): the caller's end sees the object's close as it was made, and a failed end as
// a disconnect; the object's end sees the caller's close as it was made.
const objectSaw: string[] = [];
class Sockets extends DurableObject {
  fetch() {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    server.addEventListener("message", (e: Event) => {
      const data = (e as MessageEvent).data;
      if (data === "boom") throw new Error("boom in the object's listener");
      if (data === "close-nocode") server.close();
      else if (data === "close-4001") server.close(4001, "four");
      else if (data === "close-1001") server.close(1001, "going");
      else server.send(`echo ${data}`);
    });
    server.addEventListener("close", (e: Event) => {
      const c = e as CloseEvent;
      objectSaw.push(`close ${c.code} [${c.reason}] ${c.wasClean}`);
    });
    server.addEventListener("error", (e: Event) => {
      objectSaw.push(`error ${(e as ErrorEvent).message}`);
    });
    // An object of this test's own: the package's pair and Response, which a Worker's globals are.
    return new CellsResponse(null, { status: 101, webSocket: client });
  }
}

/** What workerd's caller end (`caller`) and object end (`object`) see, per step. */
const WORKERD_STEPS: [step: string, caller: string, object: string[]][] = [
  [
    "boom",
    "close 1006 [WebSocket disconnected without sending Close frame.] false",
    ["error Uncaught Error: boom in the object's listener"],
  ],
  ["close-nocode", "close 1005 [] true", ["close 1005 [] true"]],
  ["close-4001", "close 4001 [four] true", ["close 4001 [four] true"]],
  ["close-1001", "close 1001 [going] true", ["close 1001 [going] true"]],
  ["caller-nocode", "close 1005 [] true", ["close 1005 [] true"]],
  ["caller-4002", "close 4002 [caller] true", ["close 4002 [caller] true"]],
  ["caller-1001", "close 1001 [caller] true", ["close 1001 [caller] true"]],
];

/** One step on a fresh socket from `fetch`'s 101: the caller end's close, then the object's. */
async function step(fetch: (req: Request) => Promise<Response>, what: string) {
  const res = await fetch(new Request("http://o/", { headers: { upgrade: "websocket" } }));
  const ws = (res as Response & { webSocket: WebSocket & { accept(): void } }).webSocket;
  ws.accept();
  const closed = new Promise<string>((resolve) =>
    ws.addEventListener("close", (e) => resolve(`close ${e.code} [${e.reason}] ${e.wasClean}`)),
  );
  if (what.startsWith("caller-")) {
    ws.send("hi");
    const how = what.slice("caller-".length);
    if (how === "nocode") ws.close();
    else ws.close(Number(how), "caller");
  } else ws.send(what);
  const caller = await closed;
  await new Promise((r) => setTimeout(r, 200));
  return { caller, object: objectSaw.splice(0) };
}

describe("P599 a WebSocket to an object on another celld node closes as on workerd", () => {
  it("through the peer tunnel, as on one node", async () => {
    const store = memoryObjectStore();
    const bucket = celldBucket(store, { node: "owner599" });
    const owner = createCellRuntime({
      worker: { Sockets, default: {} },
      durableObjects: { S: { className: "Sockets" } },
      openSql: nodeSqliteOpener(),
      storage: bucket,
    });
    const peer = await startCelldPeerServer({ runtime: owner, store, node: "owner599" });
    await (await bucket.ownership.tryAcquire("S/warm-owner599"))?.release();
    await bucket.advertise(peer.addr);
    // biome-ignore lint/suspicious/noExplicitAny: the namespace binding, untyped here
    const ns = owner.env.S as any;
    const id = ns.idFromName("x");
    const ep = (await celldPeers({ store, node: "caller599" }).endpoint(
      "owner599",
      `Sockets/${id.toString()}`,
      "x",
    ))!;
    try {
      const local = (req: Request) => ns.get(id).fetch(req) as Promise<Response>;
      const tunnel = (req: Request) => ep.fetch(req);
      for (const [what, caller, object] of WORKERD_STEPS) {
        expect({ what, ...(await step(local, what)) }).toEqual({ what, caller, object });
        expect({ what, ...(await step(tunnel, what)) }).toEqual({ what, caller, object });
      }
    } finally {
      await peer.close();
      await owner.close();
    }
  }, 30_000);
});
