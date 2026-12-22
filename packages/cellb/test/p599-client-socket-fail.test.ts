import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProject, PRIVATE_NETWORK } from "@statewalker/cellb/node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

// statewalker/cellb.dev#599: a client socket (`new WebSocket(url)`) whose message listener
// throws is errored out, as workerd 1.20261217.1's read loop errors it out (recorded with the
// pinned workerd through Miniflare, the server a `ws` echo server on a local port): an `error`
// event carries the exception, the socket is CLOSED with no `close` event, its connection is
// dropped without a close frame (the server sees 1006), later sends and closes do nothing, and
// what the server still sends is not dispatched. With spec_compliant_dispatch_exceptions the
// exception is reported and the next listener runs first; without it, the dispatch ends there.
const WORKER = `
const log = [];
addEventListener("error", (e) => {
  log.push("global error " + e.message);
  e.preventDefault();
});
export default {
  async fetch(request) {
    const target = new URL(request.url).searchParams.get("to");
    const ws = new WebSocket(target);
    const done = new Promise((resolve) => {
      ws.addEventListener("open", () => { log.push("open"); ws.send("boom-please"); });
      ws.addEventListener("message", (e) => {
        log.push("first listener " + e.data);
        throw new Error("boom in client listener");
      });
      ws.addEventListener("message", (e) => { log.push("second listener " + e.data); });
      ws.addEventListener("error", (e) => {
        log.push("error " + e.message + " (" + e.error?.message + ")");
        resolve();
      });
      ws.addEventListener("close", (e) => { log.push("close " + e.code + " " + e.wasClean); resolve(); });
    });
    await Promise.race([done, new Promise((r) => setTimeout(r, 1500))]);
    await new Promise((r) => setTimeout(r, 300));
    log.push("readyState " + ws.readyState);
    try { ws.send("after"); log.push("send after ok"); } catch (e) { log.push("send after threw " + e.name + ": " + e.message); }
    try { ws.close(); log.push("close() ok"); } catch (e) { log.push("close() threw " + e.name + ": " + e.message); }
    try { ws.close(4000, "x"); log.push("close(4000) ok"); } catch (e) { log.push("close(4000) threw " + e.name + ": " + e.message); }
    await new Promise((r) => setTimeout(r, 300));
    return Response.json(log.splice(0));
  },
};
`;

const ERROR = "error Uncaught Error: boom in client listener (boom in client listener)";
const AFTER = ["readyState 3", "send after ok", "close() ok", "close(4000) ok"];
const WORKERD: Record<string, string[]> = {
  "2026-12-17": [
    "open",
    "first listener boom-please",
    "global error Uncaught Error: boom in client listener",
    "second listener boom-please",
    ERROR,
    ...AFTER,
  ],
  "2024-01-01": ["open", "first listener boom-please", ERROR, ...AFTER],
};

let dir: string;
let wss: WebSocketServer;
const serverSaw: string[] = [];
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "cellb-client-fail-"));
  writeFileSync(join(dir, "index.js"), WORKER);
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  wss.on("connection", (s) => {
    s.on("message", (d) => {
      serverSaw.push(`server got ${d}`);
      s.send(String(d));
      setTimeout(() => s.send("later"), 100);
    });
    s.on("close", (code, reason) => serverSaw.push(`server close ${code} [${reason}]`));
  });
});
afterAll(() => {
  wss.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("P599 a client socket whose listener throws is errored out, as on workerd", () => {
  for (const date of Object.keys(WORKERD))
    it(`compatibility date ${date}`, async () => {
      writeFileSync(
        join(dir, "wrangler.jsonc"),
        JSON.stringify({ name: "client-fail", main: "index.js", compatibility_date: date }),
      );
      const project = await loadProject(dir, { network: PRIVATE_NETWORK });
      try {
        const to = `ws://127.0.0.1:${(wss.address() as { port: number }).port}/`;
        const res = await project.fetch(new Request(`http://w/?to=${encodeURIComponent(to)}`));
        expect(await res.json()).toEqual(WORKERD[date]);
        await new Promise((r) => setTimeout(r, 300));
        expect(serverSaw.splice(0)).toEqual(["server got boom-please", "server close 1006 []"]);
      } finally {
        await project.close();
      }
    }, 30_000);
});
