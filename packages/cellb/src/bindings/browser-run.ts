/**
 * Browser Run (`env.BROWSER`, wrangler `browser: { binding }`), served on a CDP browser endpoint
 * the host names: Kitesurf's `ws://…/devtools/browser` (Cloudflare's browser engine Worker, on
 * workerd or on CellB), or a Chrome started with `--remote-debugging-port`. Each session is one
 * connection to that endpoint, so one browser.
 *
 * The binding answers what `@cloudflare/puppeteer` (and `@cloudflare/playwright`) send to it:
 *
 *   POST /v1/devtools/browser?keep_alive=…        → { sessionId }  (acquire)
 *   GET  /v1/devtools/browser/<sessionId>  + Upgrade → a WebSocket: CDP frames, both ways
 *   GET  /v1/devtools/browser?browser=…    + Upgrade → a session of its own, ended with its socket
 *   GET  /v1/sessions | /v1/history | /v1/limits
 *
 * and the binding's RPC methods: acquire, launch, connectSession, getSession, listSessions,
 * history, limits, closeSession. A session left without a connection closes after `keep_alive`
 * (60 s by default, 10 min at most), as on Cloudflare. Not provided: Live View, quick actions,
 * recordings, `lab`, `outboundByHost` and guardrails (accepted, not enforced).
 */
import { CellsResponse, type CfWebSocket, WebSocketPair } from "../ws/server.js";

/** Plain data, so that it can travel to a browser worker with the rest of a project's options. */
export interface BrowserRunOptions {
  /** The WebSocket URL of a CDP browser endpoint, e.g. `ws://127.0.0.1:8787/devtools/browser`. */
  endpoint: string;
  /** Sessions open at once; an acquire beyond it is refused with 429 (default 10). */
  maxConcurrentSessions?: number;
}

const DEFAULT_KEEP_ALIVE = 60_000;
const MAX_KEEP_ALIVE = 600_000;
const HISTORY = 100;

interface SessionInfo {
  sessionId: string;
  startTime: number;
  endTime?: number;
  closeReasonText?: string;
  connectionId?: string;
  connectionStartTime?: number;
  connectionEndTime?: number;
}

interface Session {
  info: SessionInfo;
  engine: WebSocket;
  keepAlive: number;
  /** Ended with its first connection (`?browser=…`). */
  direct: boolean;
  client?: CfWebSocket;
  idle?: ReturnType<typeof setTimeout>;
  /** printToPDF requests that asked for a stream ("<sessionId>|<id>"), and the streams made. */
  printing: Set<string>;
  streams: Map<string, { bytes: string; at: number }>;
  /** Creates the client asked for ("<sessionId>|<id>" → method), and what they made. */
  asked: Map<string, string>;
  targets: Set<string>;
  contexts: Set<string>;
}

/**
 * `Browser.close` from a client ends its session, not the browser (statewalker/cellb.dev#421): on
 * Cloudflare, `browser.close()` closes one session. A plain Chrome endpoint is one browser for
 * every connection, and would quit for all of them. The binding answers it and ends the session,
 * which closes the targets and browser contexts the session created. Also notes the session's
 * creates, to know what it made. Returns the answer to send, if the binding answers the frame.
 */
function ownSession(s: Session, frame: unknown): string | undefined {
  if (typeof frame !== "string") return undefined;
  if (!frame.includes('"Browser.close"') && !frame.includes('"Target.create')) return undefined;
  const msg = parsed(frame) as { id?: number; method?: string; sessionId?: string } | undefined;
  if (!msg || msg.id === undefined) return undefined;
  // On any CDP session: Chrome quits for every client whichever session carries it.
  if (msg.method === "Browser.close")
    return JSON.stringify({
      id: msg.id,
      result: {},
      ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
    });
  // A target made through a page's session is the session's too.
  if (msg.method === "Target.createTarget" || msg.method === "Target.createBrowserContext")
    s.asked.set(`${msg.sessionId ?? ""}|${msg.id}`, msg.method);
  return undefined;
}

/**
 * Notes what an engine's answer to one of the session's creates made, and the pages its pages
 * open (`window.open`, a link to a new tab): Chrome reports those as `Target.targetCreated` with
 * the opener's id, to a client that discovers targets, as puppeteer does.
 */
function noteCreated(s: Session, frame: unknown) {
  if (typeof frame !== "string") return;
  const opened = s.targets.size > 0 && frame.includes('"Target.targetCreated"');
  if (!opened && (!s.asked.size || !frame.includes('"id"'))) return;
  const msg = parsed(frame) as
    | {
        id?: number;
        method?: string;
        sessionId?: string;
        params?: { targetInfo?: { targetId?: string; openerId?: string } };
        result?: { targetId?: string; browserContextId?: string };
      }
    | undefined;
  if (!msg) return;
  const info = msg.params?.targetInfo;
  if (msg.method === "Target.targetCreated" && info?.targetId && info.openerId) {
    if (s.targets.has(info.openerId)) s.targets.add(info.targetId);
    return;
  }
  if (msg.id === undefined) return;
  const key = `${msg.sessionId ?? ""}|${msg.id}`;
  const method = s.asked.get(key);
  if (!method) return;
  s.asked.delete(key);
  if (method === "Target.createTarget" && msg.result?.targetId) s.targets.add(msg.result.targetId);
  if (method === "Target.createBrowserContext" && msg.result?.browserContextId)
    s.contexts.add(msg.result.browserContextId);
}

/**
 * `Page.printToPDF` with `transferMode: "ReturnAsStream"` (puppeteer's `page.pdf()` and
 * `createPDFStream()` always ask for it): Kitesurf answers with the PDF inline. The binding then
 * keeps the data, answers with a stream handle of its own, and serves `IO.read` / `IO.close` on
 * it, as Chrome does.
 */
function ownStream(s: Session, frame: unknown): string | undefined {
  if (typeof frame !== "string") return undefined; // binary: not CDP, passed on as it is
  if (!frame.includes('"Page.printToPDF"') && !frame.includes('"IO.')) return undefined;
  const msg = parsed(frame) as {
    id: number;
    method: string;
    sessionId?: string;
    params?: { transferMode?: string; handle?: string; size?: number };
  };
  if (!msg) return undefined;
  if (msg.method === "Page.printToPDF" && msg.params?.transferMode === "ReturnAsStream") {
    s.printing.add(`${msg.sessionId ?? ""}|${msg.id}`);
    return undefined;
  }
  const handle = msg.params?.handle ?? "";
  const stream = s.streams.get(handle);
  if (!stream || (msg.method !== "IO.read" && msg.method !== "IO.close")) return undefined;
  const answer = (result: unknown) =>
    JSON.stringify({ id: msg.id, result, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) });
  if (msg.method === "IO.close") {
    s.streams.delete(handle);
    return answer({});
  }
  const size = msg.params?.size && msg.params.size > 0 ? msg.params.size : 1 << 20;
  const chunk = stream.bytes.slice(stream.at, stream.at + size);
  stream.at += chunk.length;
  return answer({ base64Encoded: true, data: btoa(chunk), eof: stream.at >= stream.bytes.length });
}

/** A frame's JSON, or undefined for one that is not (passed on unchanged: never a throw). */
function parsed(frame: string): unknown {
  try {
    return JSON.parse(frame);
  } catch {
    return undefined;
  }
}

/** An engine's answer to a printToPDF that asked for a stream: the data kept, a handle sent. */
function streamed(s: Session, frame: unknown): unknown {
  if (typeof frame !== "string" || !s.printing.size || !frame.includes('"id"')) return frame;
  const msg = parsed(frame) as
    | {
        id?: number;
        sessionId?: string;
        result?: { data?: string; stream?: string };
      }
    | undefined;
  if (!msg) return frame;
  const key = `${msg.sessionId ?? ""}|${msg.id}`;
  if (msg.id === undefined || !s.printing.delete(key)) return frame;
  if (!msg.result || msg.result.stream || typeof msg.result.data !== "string") return frame;
  const handle = `cellb-pdf-${crypto.randomUUID()}`;
  s.streams.set(handle, { bytes: atob(msg.result.data), at: 0 });
  return JSON.stringify({ ...msg, result: { stream: handle } });
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The `env.BROWSER` object of a project: a Fetcher with Browser Run's RPC methods. */
export function browserRun(opts: BrowserRunOptions) {
  const sessions = new Map<string, Session>();
  const history: SessionInfo[] = [];
  const max = opts.maxConcurrentSessions ?? 10;
  /** Acquires waiting for their engine socket to open. */
  let connecting = 0;
  /** Set by close(): no acquire succeeds after it, and one still connecting is closed. */
  let closed = false;

  const end = (s: Session, reason: string) => {
    if (s.info.endTime !== undefined) return;
    s.info.endTime = Date.now();
    s.info.closeReasonText = reason;
    if (s.idle) clearTimeout(s.idle);
    sessions.delete(s.info.sessionId);
    history.unshift({ ...s.info });
    history.length = Math.min(history.length, HISTORY);
    if (s.engine.readyState === 1) {
      // What the session made goes with it; ids far above a client's own.
      let id = 2_000_000_000;
      for (const targetId of s.targets)
        s.engine.send(
          JSON.stringify({ id: id++, method: "Target.closeTarget", params: { targetId } }),
        );
      for (const browserContextId of s.contexts)
        s.engine.send(
          JSON.stringify({
            id: id++,
            method: "Target.disposeBrowserContext",
            params: { browserContextId },
          }),
        );
    }
    if (s.engine.readyState < 2) s.engine.close();
    if (s.client && s.client.readyState < 2) s.client.close(1000, reason);
  };
  const idle = (s: Session) => {
    if (s.idle) clearTimeout(s.idle);
    s.idle = setTimeout(() => end(s, "BrowserIdle"), s.keepAlive);
    (s.idle as { unref?: () => void }).unref?.();
  };

  async function acquire(keepAlive?: number, direct = false): Promise<Session> {
    if (closed)
      throw Object.assign(new Error("Browser Run: the runtime is closed"), { status: 503 });
    // Acquires still connecting count too: they run at once, and each awaits its engine socket.
    if (sessions.size + connecting >= max)
      throw Object.assign(new Error(`Browser Run: ${max} sessions are open already`), {
        status: 429,
      });
    const engine = new WebSocket(opts.endpoint); // throws on a malformed endpoint, before counting
    engine.binaryType = "arraybuffer"; // binary frames reach the client as bytes, not a Blob
    connecting++;
    await new Promise<void>((resolve, reject) => {
      engine.addEventListener("open", () => resolve(), { once: true });
      engine.addEventListener(
        "error",
        () =>
          reject(
            Object.assign(new Error(`Browser Run: the engine at ${opts.endpoint} is unreachable`), {
              status: 502,
            }),
          ),
        { once: true },
      );
    }).finally(() => connecting--);
    if (closed) {
      engine.close();
      throw Object.assign(new Error("Browser Run: the runtime is closed"), { status: 503 });
    }
    const ms = keepAlive !== undefined && keepAlive > 0 ? keepAlive : DEFAULT_KEEP_ALIVE;
    const s: Session = {
      info: { sessionId: crypto.randomUUID(), startTime: Date.now() },
      engine,
      keepAlive: Math.min(ms, MAX_KEEP_ALIVE),
      direct,
      printing: new Set(),
      streams: new Map(),
      asked: new Map(),
      targets: new Set(),
      contexts: new Set(),
    };
    sessions.set(s.info.sessionId, s);
    engine.addEventListener("message", (e) => {
      // Events while no client is connected are dropped, as when Cloudflare's client is away.
      noteCreated(s, e.data);
      const data = streamed(s, e.data);
      if (s.client?.readyState === 1) s.client.send(data as string | ArrayBuffer);
    });
    engine.addEventListener("close", () => end(s, "BrowserClosed"));
    if (!direct) idle(s);
    return s;
  }

  function connect(s: Session | undefined, sessionId: string): Response {
    if (!s) return new Response(`Session ${sessionId} not found`, { status: 404 });
    if (s.client) return new Response(`Session ${sessionId} is in use`, { status: 409 });
    if (s.idle) clearTimeout(s.idle);
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    server.accept();
    s.client = server;
    s.info.connectionId = crypto.randomUUID();
    s.info.connectionStartTime = Date.now();
    s.info.connectionEndTime = undefined;
    server.addEventListener("message", (e) => {
      // CDP is text: frames are passed on as they are, but for the streams this binding serves.
      const data = (e as MessageEvent).data;
      const closing = ownSession(s, data);
      if (closing) {
        server.send(closing);
        end(s, "NormalClosure");
        return;
      }
      const reply = ownStream(s, data);
      if (reply) server.send(reply);
      else if (s.engine.readyState === 1) s.engine.send(data);
    });
    server.addEventListener("close", () => {
      if (s.client !== server) return;
      s.client = undefined;
      s.info.connectionEndTime = Date.now();
      if (s.info.endTime !== undefined) return;
      if (s.direct) end(s, "NormalClosure");
      else idle(s);
      if (server.readyState < 2) server.close();
    });
    return new CellsResponse(null, { status: 101, webSocket: client });
  }

  const failed = (e: unknown) =>
    new Response((e as Error).message, { status: (e as { status?: number }).status ?? 500 });
  const limits = () => ({
    activeSessions: [...sessions.keys()].map((id) => ({ id })),
    maxConcurrentSessions: max,
    allowedBrowserAcquisitions: Math.max(0, max - sessions.size - connecting),
    timeUntilNextAllowedBrowserAcquisition: 0,
  });
  const listed = () => [...sessions.values()].map((s) => ({ ...s.info }));
  const find = (id: string) => sessions.get(id)?.info ?? history.find((h) => h.sessionId === id);
  /** What `launch` and `connectSession` return as `webSocket`: a Fetcher that clients ask for
   *  `/v1/devtools/browser/<sessionId>` with an upgrade, as they ask the binding. */
  const pinned = () => ({
    fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
  });

  async function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "");
    const upgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";
    if (path === "/v1/devtools/browser" && req.method === "POST" && !upgrade) {
      try {
        const s = await acquire(Number(url.searchParams.get("keep_alive") ?? undefined));
        return json({ sessionId: s.info.sessionId });
      } catch (e) {
        return failed(e);
      }
    }
    if (path === "/v1/devtools/browser" && upgrade) {
      try {
        const s = await acquire(undefined, true);
        return connect(s, s.info.sessionId);
      } catch (e) {
        return failed(e);
      }
    }
    const m = /^\/v1\/devtools\/browser\/([^/]+)$/.exec(path);
    if (m && upgrade) return connect(sessions.get(m[1]), m[1]);
    if (m && req.method === "DELETE") {
      const s = sessions.get(m[1]);
      if (!s) return new Response(`Session ${m[1]} not found`, { status: 404 });
      end(s, "NormalClosure");
      return json({ status: "closed" });
    }
    if (req.method === "GET") {
      if (path === "/v1/sessions") return json({ sessions: listed() });
      if (path === "/v1/history") return json({ history: history.map((h) => ({ ...h })) });
      if (path === "/v1/limits") return json(limits());
    }
    return new Response(`Browser Run: ${req.method} ${url.pathname} is not provided by CellB`, {
      status: 404,
    });
  }

  const rpcAcquire = async (o?: { keepAlive?: number }) => {
    const s = await acquire(o?.keepAlive);
    return { sessionId: s.info.sessionId };
  };
  return {
    fetch,
    acquire: rpcAcquire,
    async launch(o?: { keepAlive?: number }) {
      const { sessionId } = await rpcAcquire(o);
      return { sessionId, webSocket: pinned() };
    },
    async connectSession(sessionId: string) {
      if (!sessions.has(sessionId)) throw new Error(`Session ${sessionId} not found`);
      return { sessionId, webSocket: pinned() };
    },
    async getSession(sessionId: string) {
      const info = find(sessionId);
      return info ? { ...info } : null;
    },
    async listSessions(o?: { limit?: number; offset?: number }) {
      const all = listed();
      const from = o?.offset ?? 0;
      return all.slice(from, o?.limit === undefined ? undefined : from + o.limit);
    },
    async history(o?: { limit?: number; offset?: number }) {
      const from = o?.offset ?? 0;
      return history
        .slice(from, o?.limit === undefined ? undefined : from + o.limit)
        .map((h) => ({ ...h }));
    },
    async limits() {
      return limits();
    },
    async closeSession(sessionId: string) {
      const s = sessions.get(sessionId);
      if (s) end(s, "NormalClosure");
      return { status: "closed" as const };
    },
    /** Closes every session (the runtime's close). */
    close() {
      closed = true;
      for (const s of [...sessions.values()]) end(s, "NormalClosure");
    },
  };
}
