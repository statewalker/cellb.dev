import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { browserRun } from "../src/bindings/browser-run.js";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";

// statewalker/cellb.dev#416: Browser Run (`env.BROWSER`) served on a CDP browser endpoint the host
// names (Kitesurf's `/devtools/browser`). A fake engine here: each connection is one browser,
// which answers every command with its method and the browser's number, and closes on
// `Browser.close`.
async function fakeEngine() {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  let browsers = 0;
  const open = new Set<number>();
  wss.on("connection", (ws, req) => {
    const n = ++browsers;
    open.add(n);
    ws.on("close", () => open.delete(n));
    ws.on("message", (raw) => {
      let msg: { id: number; method: string; sessionId?: string };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return; // not CDP: a real engine ignores it too
      }
      // As Kitesurf does: the PDF inline, whatever transferMode asked for.
      if (msg.method === "Page.printToPDF")
        return ws.send(
          JSON.stringify({
            id: msg.id,
            sessionId: msg.sessionId,
            result: { data: btoa("%PDF-1.7 0123456789") },
          }),
        );
      if (msg.method === "Test.binary") return ws.send(new Uint8Array([9, 8, 7]));
      if (msg.method.startsWith("IO."))
        return ws.send(JSON.stringify({ id: msg.id, error: { code: -32601, message: "no IO" } }));
      ws.send(
        JSON.stringify({ id: msg.id, result: { method: msg.method, browser: n, path: req.url } }),
      );
      if (msg.method === "Browser.close") ws.close();
    });
  });
  const { port } = wss.address() as { port: number };
  return {
    endpoint: `ws://127.0.0.1:${port}/devtools/browser`,
    open,
    close: () => new Promise<void>((r) => wss.close(() => r())),
  };
}

const WORKER = `
const HOST = "https://fake.host";
async function cdp(env, path, methods) {
  const res = await env.BROWSER.fetch(HOST + path, { headers: { Upgrade: "websocket" } });
  if (!res.webSocket) return { status: res.status, text: await res.text() };
  const ws = res.webSocket;
  ws.accept();
  const replies = [];
  let closed = false;
  const done = new Promise((resolve) => {
    ws.addEventListener("message", (e) => {
      replies.push(JSON.parse(e.data).result);
      if (replies.length === methods.length) resolve();
    });
    ws.addEventListener("close", () => { closed = true; resolve(); });
  });
  methods.forEach((method, i) => ws.send(JSON.stringify({ id: i + 1, method })));
  await done;
  if (!closed) ws.close();
  return { replies, closedByBrowser: closed };
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const q = url.searchParams;
    if (url.pathname === "/acquire") {
      const res = await env.BROWSER.fetch(HOST + "/v1/devtools/browser?" + q, { method: "POST" });
      return new Response(await res.text(), { status: res.status });
    }
    if (url.pathname === "/connect")
      return Response.json(await cdp(env, "/v1/devtools/browser/" + q.get("id"), (q.get("m") ?? "Browser.getVersion").split(",")));
    if (url.pathname === "/direct")
      return Response.json(await cdp(env, "/v1/devtools/browser?browser=kitesurf", ["Browser.getVersion"]));
    if (["/v1/sessions", "/v1/history", "/v1/limits"].includes(url.pathname)) {
      const res = await env.BROWSER.fetch(HOST + url.pathname);
      return new Response(await res.text(), { status: res.status });
    }
    if (url.pathname === "/pdf") {
      // puppeteer's page.pdf(): printToPDF with ReturnAsStream, then IO.read until eof, IO.close.
      const { sessionId } = await (await env.BROWSER.fetch(HOST + "/v1/devtools/browser", { method: "POST" })).json();
      const res = await env.BROWSER.fetch(HOST + "/v1/devtools/browser/" + sessionId, { headers: { Upgrade: "websocket" } });
      const ws = res.webSocket;
      ws.accept();
      let next = 0;
      const waiting = new Map();
      ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); waiting.get(m.id)?.(m); });
      const send = (method, params) => new Promise((resolve) => {
        const id = ++next; waiting.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params, sessionId: "page-1" }));
      });
      const printed = await send("Page.printToPDF", { transferMode: "ReturnAsStream" });
      const chunks = [];
      for (;;) {
        const r = await send("IO.read", { handle: printed.result.stream, size: 8 });
        chunks.push(r.result.base64Encoded ? atob(r.result.data) : r.result.data);
        if (r.result.eof) break;
      }
      const closed = await send("IO.close", { handle: printed.result.stream });
      const inline = await send("Page.printToPDF", {});
      ws.close();
      return Response.json({ printed: { ...printed, result: Object.keys(printed.result) }, sessionOf: printed.sessionId, pdf: chunks.join(""), reads: chunks.length, closed, inline: atob(inline.result.data) });
    }
    if (url.pathname === "/rpc") {
      const { sessionId } = await env.BROWSER.acquire({ keepAlive: 60000 });
      const session = await env.BROWSER.getSession(sessionId);
      const listed = (await env.BROWSER.listSessions()).map((s) => s.sessionId);
      const limits = await env.BROWSER.limits();
      const closed = await env.BROWSER.closeSession(sessionId);
      const after = await env.BROWSER.getSession(sessionId);
      return Response.json({ sessionId, session, listed, limits, closed, after });
    }
    return new Response("not found", { status: 404 });
  },
};
`;

async function project(browser?: { endpoint: string }) {
  const dir = mkdtempSync(join(tmpdir(), "p95-"));
  writeFileSync(join(dir, "index.js"), WORKER);
  writeFileSync(
    join(dir, "wrangler.json"),
    JSON.stringify({ name: "p95", main: "index.js", browser: { binding: "BROWSER" } }),
  );
  const p = await loadNodeProject(dir, {
    openSql: nodeSqliteOpener(),
    files: new MemFilesApi(),
    browser,
  });
  const get = async (path: string) => {
    const res = await p.runtime.fetch(new Request(`http://w${path}`));
    const text = await res.text();
    try {
      return { status: res.status, body: JSON.parse(text) };
    } catch {
      return { status: res.status, body: text };
    }
  };
  return { p, get };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("P95 Browser Run on a host's CDP engine", () => {
  let engine: Awaited<ReturnType<typeof fakeEngine>>;
  beforeAll(async () => {
    engine = await fakeEngine();
  });
  afterAll(() => engine.close());

  it("is reported unsupported without a host engine", async () => {
    const { p } = await project();
    try {
      expect(p.unsupported).toEqual([
        "browser[BROWSER] (Browser Run: give the host a CDP `browser` endpoint)",
      ]);
    } finally {
      await p.runtime.close();
    }
  });

  it("acquires a session, connects to it again and again, and lists it", async () => {
    const { p, get } = await project({ endpoint: engine.endpoint });
    try {
      expect(p.unsupported).toEqual([]);
      const acquired = await get("/acquire?keep_alive=60000");
      expect(acquired.status).toBe(200);
      const { sessionId } = acquired.body;
      expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);

      const first = await get(`/connect?id=${sessionId}&m=Browser.getVersion,Target.getTargets`);
      expect(first.body.replies).toEqual([
        { method: "Browser.getVersion", browser: expect.any(Number), path: "/devtools/browser" },
        {
          method: "Target.getTargets",
          browser: first.body.replies[0].browser,
          path: "/devtools/browser",
        },
      ]);
      // The browser outlives the connection: a second connection reaches the same one.
      await sleep(20);
      const second = await get(`/connect?id=${sessionId}`);
      expect(second.body.replies[0].browser).toBe(first.body.replies[0].browser);

      const sessions = await get("/v1/sessions");
      expect(sessions.body.sessions).toEqual([
        expect.objectContaining({ sessionId, startTime: expect.any(Number) }),
      ]);
      const limits = await get("/v1/limits");
      expect(limits.body).toEqual({
        activeSessions: [{ id: sessionId }],
        maxConcurrentSessions: expect.any(Number),
        allowedBrowserAcquisitions: expect.any(Number),
        timeUntilNextAllowedBrowserAcquisition: 0,
      });

      // A connection is free again once its close reached the binding.
      await sleep(20);
      // Browser.close ends the session: the binding answers it, and the client sees the close.
      const closing = await get(`/connect?id=${sessionId}&m=Browser.close`);
      expect(closing.body.replies[0]).toEqual({});
      await sleep(50);
      expect((await get("/v1/sessions")).body.sessions).toEqual([]);
      expect((await get("/v1/history")).body.history).toEqual([
        expect.objectContaining({
          sessionId,
          endTime: expect.any(Number),
          closeReasonText: "NormalClosure",
        }),
      ]);
      const gone = await get(`/connect?id=${sessionId}`);
      expect(gone.body.status).toBe(404);
    } finally {
      await p.runtime.close();
    }
  });

  it("closes a session left idle for keep_alive, not while it is connected", async () => {
    const { p, get } = await project({ endpoint: engine.endpoint });
    try {
      const { sessionId } = (await get("/acquire?keep_alive=150")).body;
      const before = engine.open.size;
      // Held open by a connection: it does not expire while one is connected.
      const held = await p.runtime.fetch(
        new Request(`http://w/connect?id=${sessionId}&m=Browser.getVersion`),
      );
      expect((await held.json()).replies).toHaveLength(1);
      await sleep(400);
      expect((await get("/v1/sessions")).body.sessions).toEqual([]);
      expect((await get("/v1/history")).body.history).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ sessionId, closeReasonText: "BrowserIdle" }),
        ]),
      );
      await sleep(20);
      expect(engine.open.size).toBe(before - 1);
    } finally {
      await p.runtime.close();
    }
  });

  it("serves printToPDF's ReturnAsStream itself for an engine that answers inline (Kitesurf)", async () => {
    const { p, get } = await project({ endpoint: engine.endpoint });
    try {
      const r = (await get("/pdf")).body;
      expect(r.printed.result).toEqual(["stream"]);
      expect(r.sessionOf).toBe("page-1");
      expect(r.pdf).toBe("%PDF-1.7 0123456789");
      expect(r.reads).toBe(3);
      expect(r.closed).toMatchObject({ result: {}, sessionId: "page-1" });
      expect(r.inline).toBe("%PDF-1.7 0123456789");
    } finally {
      await p.runtime.close();
    }
  });

  it("opens a direct session for ?browser=kitesurf and answers the binding's RPC methods", async () => {
    const { p, get } = await project({ endpoint: engine.endpoint });
    try {
      const direct = await get("/direct");
      expect(direct.body.replies[0]).toMatchObject({ method: "Browser.getVersion" });
      await sleep(20);
      // A direct session ends with its connection.
      expect((await get("/v1/sessions")).body.sessions).toEqual([]);

      const rpc = (await get("/rpc")).body;
      expect(rpc.session).toMatchObject({ sessionId: rpc.sessionId });
      expect(rpc.listed).toEqual([rpc.sessionId]);
      expect(rpc.limits.activeSessions).toEqual([{ id: rpc.sessionId }]);
      expect(rpc.closed).toEqual({ status: "closed" });
      expect(rpc.after).toMatchObject({ sessionId: rpc.sessionId, endTime: expect.any(Number) });
    } finally {
      await p.runtime.close();
    }
  });
});

// Review of statewalker/cellb.dev#418: the binding on its own, in this realm.
describe("P95 Browser Run binding: bad frames, the session limit, close", () => {
  let engine: Awaited<ReturnType<typeof fakeEngine>>;
  beforeAll(async () => {
    engine = await fakeEngine();
  });
  afterAll(() => engine.close());

  const acquire = (b: ReturnType<typeof browserRun>) =>
    b.fetch("https://fake.host/v1/devtools/browser", { method: "POST" });

  it("passes binary and non-JSON frames on without throwing", async () => {
    const errors: unknown[] = [];
    const onError = (e: unknown) => errors.push(e);
    process.on("uncaughtException", onError);
    const b = browserRun({ endpoint: engine.endpoint });
    try {
      const { sessionId } = await (await acquire(b)).json();
      const res = await b.fetch(`https://fake.host/v1/devtools/browser/${sessionId}`, {
        headers: { Upgrade: "websocket" },
      });
      const ws = (res as Response & { webSocket: WebSocket & { accept(): void } }).webSocket;
      ws.accept();
      const reply = new Promise<string>((r) =>
        ws.addEventListener("message", (e) => r(String((e as MessageEvent).data))),
      );
      ws.send(new Uint8Array([1, 2, 3]));
      ws.send('not json "IO.read" "Page.printToPDF"');
      ws.send(JSON.stringify({ id: 7, method: "Browser.getVersion" }));
      expect(JSON.parse(await reply)).toMatchObject({ id: 7 });
      // The engine's binary frames reach the client as the same bytes.
      const bytes = new Promise<unknown>((r) =>
        ws.addEventListener("message", (e) => r((e as MessageEvent).data)),
      );
      ws.send(JSON.stringify({ id: 8, method: "Test.binary" }));
      expect([...new Uint8Array((await bytes) as ArrayBuffer)]).toEqual([9, 8, 7]);
      await sleep(20);
      expect(errors).toEqual([]);
    } finally {
      process.off("uncaughtException", onError);
      b.close();
    }
  });

  it("holds maxConcurrentSessions when acquires run at once", async () => {
    const b = browserRun({ endpoint: engine.endpoint, maxConcurrentSessions: 2 });
    try {
      const statuses = (await Promise.all([1, 2, 3, 4, 5].map(() => acquire(b)))).map(
        (r) => r.status,
      );
      expect(statuses.filter((s) => s === 200)).toHaveLength(2);
      expect(statuses.filter((s) => s === 429)).toHaveLength(3);
      expect((await b.limits()).activeSessions).toHaveLength(2);
    } finally {
      b.close();
    }
  });

  it("leaves no browser open for an acquire still pending at close, and refuses acquires after it", async () => {
    await sleep(50); // earlier tests' sockets finish closing
    const before = engine.open.size;
    const b = browserRun({ endpoint: engine.endpoint });
    const pending = acquire(b);
    b.close();
    expect((await pending).status).toBe(503);
    expect((await acquire(b)).status).toBe(503);
    await sleep(50);
    expect(engine.open.size).toBe(before);
  });
});

// statewalker/cellb.dev#421: on a plain Chrome endpoint, every connection drives one shared
// browser, and `Browser.close` quits it for all of them. A fake of that: one browser for every
// connection, which records the commands it gets and closes every socket on `Browser.close`.
async function sharedEngine() {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => wss.once("listening", r));
  const got: string[] = [];
  const targets = new Set<string>();
  const contexts = new Set<string>();
  let quit = false;
  let n = 0;
  wss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw)) as {
        id: number;
        method: string;
        sessionId?: string;
        params?: { targetId?: string; browserContextId?: string };
      };
      got.push(msg.method);
      let result: unknown = {};
      if (msg.method === "Target.createTarget") {
        result = { targetId: `t${++n}` };
        targets.add(`t${n}`);
      } else if (msg.method === "Target.createBrowserContext") {
        result = { browserContextId: `c${++n}` };
        contexts.add(`c${n}`);
      } else if (msg.method === "Target.closeTarget") {
        targets.delete(msg.params?.targetId ?? "");
        result = { success: true };
      } else if (msg.method === "Target.disposeBrowserContext") {
        contexts.delete(msg.params?.browserContextId ?? "");
      }
      if (msg.method === "Test.popup") {
        // A page opening another (window.open): Chrome tells every discovering client.
        targets.add(`t${++n}`);
        const targetInfo = { targetId: `t${n}`, type: "page", openerId: msg.params?.targetId };
        for (const c of wss.clients)
          c.send(JSON.stringify({ method: "Target.targetCreated", params: { targetInfo } }));
      }
      ws.send(JSON.stringify({ id: msg.id, result, sessionId: msg.sessionId }));
      if (msg.method === "Browser.close") {
        quit = true;
        for (const c of wss.clients) c.close();
      }
    });
  });
  const { port } = wss.address() as { port: number };
  return {
    endpoint: `ws://127.0.0.1:${port}/devtools/browser/shared`,
    got,
    targets,
    contexts,
    quit: () => quit,
    close: () => new Promise<void>((r) => wss.close(() => r())),
  };
}

describe("P95 Browser Run binding: browser.close() on a shared engine (#421)", () => {
  it("ends only the caller's session, closing what it opened, and leaves the browser running", async () => {
    const engine = await sharedEngine();
    const b = browserRun({ endpoint: engine.endpoint });
    const open = async () => {
      const { sessionId } = await (
        await b.fetch("https://fake.host/v1/devtools/browser", { method: "POST" })
      ).json();
      const res = await b.fetch(`https://fake.host/v1/devtools/browser/${sessionId}`, {
        headers: { Upgrade: "websocket" },
      });
      const ws = (res as Response & { webSocket: WebSocket & { accept(): void } }).webSocket;
      ws.accept();
      const waiting = new Map<number, (m: { result?: Record<string, string> }) => void>();
      ws.addEventListener("message", (e) => {
        const m = JSON.parse(String((e as MessageEvent).data));
        waiting.get(m.id)?.(m);
      });
      const closed = new Promise<void>((r) => ws.addEventListener("close", () => r()));
      let id = 0;
      const send = (method: string, params?: unknown, sessionId?: string) =>
        new Promise<{ result?: Record<string, string> }>((resolve) => {
          waiting.set(++id, resolve);
          ws.send(JSON.stringify({ id, method, params, sessionId }));
        });
      return { sessionId, send, closed };
    };
    try {
      const a = await open();
      const other = await open();
      const context = (await a.send("Target.createBrowserContext")).result?.browserContextId;
      const page = (
        await a.send("Target.createTarget", { url: "about:blank", browserContextId: context })
      ).result?.targetId;
      const kept = (await other.send("Target.createTarget", { url: "about:blank" })).result
        ?.targetId;
      // Created through a page's own CDP session, and opened by a page (a popup).
      const fromPage = (await a.send("Target.createTarget", { url: "about:blank" }, "page-sid"))
        .result?.targetId;
      await a.send("Test.popup", { targetId: page });
      const popup = [...engine.targets].at(-1);

      // puppeteer's browser.close(): answered, and the caller's socket closes.
      expect(await a.send("Browser.close")).toMatchObject({ result: {} });
      await a.closed;
      await sleep(50);

      expect(engine.quit()).toBe(false);
      expect(engine.got).not.toContain("Browser.close");
      expect(engine.targets.has(page ?? "")).toBe(false);
      expect(engine.targets.has(fromPage ?? "")).toBe(false);
      expect(engine.targets.has(popup ?? "")).toBe(false);
      expect(engine.contexts.has(context ?? "")).toBe(false);
      expect(engine.targets.has(kept ?? "")).toBe(true);
      // The other session still drives the browser.
      expect(await other.send("Browser.getVersion")).toMatchObject({ result: {} });
      const ended = (await b.history()).find(
        (h: { sessionId: string }) => h.sessionId === a.sessionId,
      );
      expect(ended).toMatchObject({ closeReasonText: "NormalClosure" });
    } finally {
      b.close();
      await engine.close();
    }
  });

  it("ends the session for a Browser.close sent on a page's own session too", async () => {
    const engine = await sharedEngine();
    const b = browserRun({ endpoint: engine.endpoint });
    try {
      const { sessionId } = await (
        await b.fetch("https://fake.host/v1/devtools/browser", { method: "POST" })
      ).json();
      const res = await b.fetch(`https://fake.host/v1/devtools/browser/${sessionId}`, {
        headers: { Upgrade: "websocket" },
      });
      const ws = (res as Response & { webSocket: WebSocket & { accept(): void } }).webSocket;
      ws.accept();
      const reply = new Promise<unknown>((r) =>
        ws.addEventListener("message", (e) => r(JSON.parse(String((e as MessageEvent).data)))),
      );
      const closed = new Promise<void>((r) => ws.addEventListener("close", () => r()));
      ws.send(JSON.stringify({ id: 5, method: "Browser.close", sessionId: "page-sid" }));
      expect(await reply).toEqual({ id: 5, result: {}, sessionId: "page-sid" });
      await closed;
      await sleep(50);
      expect(engine.quit()).toBe(false);
      expect(engine.got).not.toContain("Browser.close");
    } finally {
      b.close();
      await engine.close();
    }
  });
});
