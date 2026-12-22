// Worker code's internet service on Node, as `workerd serve` builds it from a wrangler
// configuration: fetch(), connect() and new WebSocket(url) reach public addresses only, with
// workerd's errors (recorded with workerd serve 2026-12-17); the host opens private addresses
// with `network: PRIVATE_NETWORK` (workerd's `allow = ["public", "private"]`).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProject, type NetworkOptions, PRIVATE_NETWORK } from "@statewalker/cellb/node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

const WORKER = `
import { connect } from "cloudflare:sockets";
const describe = (e) => ({ name: e?.name, message: e?.message });
export default {
  async fetch(req) {
    const u = new URL(req.url);
    const t = u.searchParams.get("t");
    try {
      if (u.pathname === "/fetch") {
        const r = await fetch(t);
        return Response.json({ status: r.status, body: await r.text() });
      }
      if (u.pathname === "/global-fetch") {
        const r = await globalThis.fetch(t);
        return Response.json({ status: r.status });
      }
      if (u.pathname === "/upgrade") {
        const r = await fetch(t, { headers: { Upgrade: "websocket" } });
        return Response.json({ status: r.status });
      }
      if (u.pathname === "/connect") {
        const s = connect(t);
        const out = {};
        try { await s.opened; out.opened = "ok"; } catch (e) { out.opened = describe(e); }
        try { await s.closed; out.closed = "ok"; } catch (e) { out.closed = describe(e); }
        try { await s.writable.getWriter().write(new Uint8Array([1])); out.write = "ok"; } catch (e) { out.write = describe(e); }
        return Response.json(out);
      }
      if (u.pathname === "/ws") {
        const ws = new WebSocket(t);
        const events = [];
        await new Promise((res) => {
          ws.addEventListener("open", () => { events.push("open"); ws.close(); res(); });
          ws.addEventListener("error", (e) => events.push({ error: e.message, cause: e.error?.message }));
          ws.addEventListener("close", (e) => { events.push({ close: e.code, reason: e.reason, wasClean: e.wasClean }); res(); });
        });
        return Response.json({ events, readyState: ws.readyState, isWebSocket: ws instanceof WebSocket });
      }
    } catch (e) {
      return Response.json({ thrown: describe(e) });
    }
    return new Response("?");
  },
};
`;

let dir: string;
let http: Server;
let port: number;
let wss: WebSocketServer;
let wsPort: number;
let redirector: Server;
let redirectPort: number;

const listen = (s: Server, host = "127.0.0.1") =>
  new Promise<number>((r) => s.listen(0, host, () => r((s.address() as { port: number }).port)));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "cellb-network-"));
  writeFileSync(join(dir, "wrangler.jsonc"), '{ "name": "net", "main": "index.js" }');
  writeFileSync(join(dir, "index.js"), WORKER);
  http = createServer((_q, a) => a.end("hello"));
  port = await listen(http);
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  wsPort = (wss.address() as { port: number }).port;
  // A server on 127.0.0.1 redirecting to another loopback address (127.0.0.2).
  redirector = createServer((_q, a) => {
    a.writeHead(302, { location: `http://127.0.0.2:${port}/` });
    a.end();
  });
  redirectPort = await listen(redirector);
});
afterAll(async () => {
  http.close();
  redirector.close();
  wss.close();
  rmSync(dir, { recursive: true, force: true });
});

async function run(network: NetworkOptions | undefined, path: string) {
  const project = await loadProject(dir, network ? { network } : {});
  try {
    return await (await project.fetch(new Request(`http://worker${path}`))).json();
  } finally {
    await project.close();
  }
}

describe("Worker code's internet service (Node)", () => {
  it("fetch() to loopback and private addresses fails as on workerd serve", async () => {
    expect(await run(undefined, `/fetch?t=http://127.0.0.1:${port}/`)).toEqual({
      thrown: {
        name: "Error",
        message: `Network connection failed: connecting to 127.0.0.1:${port} is not allowed`,
      },
    });
    expect(await run(undefined, `/global-fetch?t=http://localhost:${port}/`)).toEqual({
      thrown: {
        name: "Error",
        message: `Network connection failed: connecting to localhost:${port} is not allowed`,
      },
    });
    expect(await run(undefined, "/fetch?t=http://10.0.0.5/")).toEqual({
      thrown: {
        name: "Error",
        message: "Network connection failed: connecting to 10.0.0.5:80 is not allowed",
      },
    });
  });

  it("a refused WebSocket upgrade by fetch() is workerd's internal error", async () => {
    const out = await run(undefined, `/upgrade?t=http://127.0.0.1:${port}/`);
    expect(out.thrown.message).toMatch(/^internal error; reference = [0-9a-z]{24}$/);
  });

  it("connect() to loopback gives workerd's refused socket", async () => {
    const refused = {
      name: "Error",
      message: "proxy request failed, cannot connect to the specified address",
    };
    expect(await run(undefined, `/connect?t=127.0.0.1:${port}`)).toEqual({
      opened: refused,
      closed: refused,
      write: { name: "Error", message: `jsg.Error: ${refused.message}` },
    });
  });

  it("new WebSocket(url) to loopback never opens: workerd's error and close events", async () => {
    const out = await run(undefined, `/ws?t=ws://127.0.0.1:${wsPort}/`);
    expect(out.events).toHaveLength(2);
    expect(out.events[0].error).toMatch(
      /^Uncaught Error: internal error; reference = [0-9a-z]{24}$/,
    );
    expect(out.events[0].cause).toMatch(/^internal error; reference = /);
    expect(out.events[1]).toEqual({
      close: 1006,
      reason: "Failed to establish websocket connection",
      wasClean: false,
    });
    expect(out.readyState).toBe(3);
    expect(out.isWebSocket).toBe(true);
  });

  it('the host\'s opt-in (workerd\'s allow = ["public", "private"]) reaches them', async () => {
    expect(await run(PRIVATE_NETWORK, `/fetch?t=http://127.0.0.1:${port}/`)).toEqual({
      status: 200,
      body: "hello",
    });
    const ws = await run(PRIVATE_NETWORK, `/ws?t=ws://127.0.0.1:${wsPort}/`);
    expect(ws.events[0]).toBe("open");
  });

  it("every connection is checked, a redirect's too", async () => {
    // 127.0.0.1 allowed, 127.0.0.2 (where the redirect leads) not.
    const out = await run(
      { allow: ["127.0.0.1/32"] },
      `/fetch?t=http://127.0.0.1:${redirectPort}/`,
    );
    expect(out.thrown?.message).toBe(
      `Network connection failed: connecting to 127.0.0.2:${port} is not allowed`,
    );
  });
});

describe("cellb serve --allow-private-network", () => {
  it("opens private addresses for the node's Worker; without it, public only", async () => {
    const { parseServeArgs } = await import("@statewalker/cellb/node");
    const bucket = ["--bucket", "s3://cells"];
    expect(parseServeArgs(["proj", ...bucket], {}).network).toBeUndefined();
    expect(parseServeArgs(["proj", "--allow-private-network", ...bucket], {}).network).toEqual({
      allow: ["public", "private"],
    });
    expect(() => parseServeArgs(["proj", "--allow-private-network=yes", ...bucket], {})).toThrow(
      /unknown option/,
    );
  });
});
