/// <reference lib="webworker" />
// Hibernation in a browser (statewalker/cellb.dev#435): each scenario starts a runtime of its own
// on SQLite WASM and an OPFS pool, lets its idle sweep evict objects in real time and wakes them
// again. The spec (e2e-browser/hibernation.spec.ts) checks what each scenario returns.
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { sahpoolOpener } from "../../../src/browser.js";
import {
  type CellRuntime,
  CellsResponse,
  createCellRuntime,
  createWebSocketClass,
  DEFAULT_HIBERNATE_AFTER_MS,
  DurableObject,
  WebSocketPair,
} from "../../../src/index.js";

type State = ConstructorParameters<typeof DurableObject>[0];
const built = { counter: 0, loader: 0, peer: 0, caller: 0, streamer: 0 };

class Counter extends DurableObject {
  memory = 0;
  constructor(ctx: State, env: unknown) {
    super(ctx, env as never);
    built.counter++;
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS hits (n INTEGER)");
  }
  async hit() {
    this.memory++;
    const kv = ((await this.ctx.storage.get<number>("kv")) ?? 0) + 1;
    await this.ctx.storage.put("kv", kv);
    this.ctx.storage.sql.exec("INSERT INTO hits VALUES (?)", kv);
    const sql = this.ctx.storage.sql.exec<{ c: number }>("SELECT count(*) AS c FROM hits").one().c;
    return { memory: this.memory, kv, sql, constructed: built.counter };
  }
  async arm(inMs: number) {
    this.memory++;
    await this.ctx.storage.setAlarm(Date.now() + inMs);
  }
  static alarms: { memory: number; constructed: number }[] = [];
  async alarm() {
    Counter.alarms.push({ memory: this.memory, constructed: built.counter });
  }
  static held?: Promise<void>;
  async hold() {
    this.memory++;
    await Counter.held;
    return this.memory;
  }
}

class Loader extends DurableObject {
  loaded: number | undefined;
  constructor(ctx: State, env: unknown) {
    super(ctx, env as never);
    built.loader++;
    ctx.blockConcurrencyWhile(async () => {
      await new Promise((r) => setTimeout(r, 50));
      this.loaded = ((await ctx.storage.get<number>("boots")) ?? 0) + 1;
      await ctx.storage.put("boots", this.loaded);
    });
  }
  async read() {
    return this.loaded;
  }
}

class Peer extends DurableObject {
  memory = 0;
  constructor(ctx: State, env: unknown) {
    super(ctx, env as never);
    built.peer++;
  }
  async inc() {
    this.memory++;
    const n = ((await this.ctx.storage.get<number>("n")) ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    return { n, memory: this.memory, constructed: built.peer };
  }
}

class Caller extends DurableObject {
  peer: { inc(): Promise<object> };
  constructor(ctx: State, env: { PEER: { getByName(n: string): Caller["peer"] } }) {
    super(ctx, env as never);
    built.caller++;
    this.peer = env.PEER.getByName("p");
  }
  async touch() {
    return built.caller;
  }
  async relay() {
    return { ...(await this.peer.inc()), caller: built.caller };
  }
}

class Streamer extends DurableObject {
  static controller?: ReadableStreamDefaultController<Uint8Array>;
  constructor(ctx: State, env: unknown) {
    super(ctx, env as never);
    built.streamer++;
  }
  async fetch(req: Request) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1] as never);
      pair[1].serializeAttachment({ name: url.searchParams.get("name") });
      return new CellsResponse(null, { status: 101, webSocket: pair[0] as never });
    }
    if (url.pathname === "/count") return new CellsResponse(String(built.streamer));
    const body = new ReadableStream<Uint8Array>({
      start: (c) => {
        Streamer.controller = c;
      },
    });
    return new CellsResponse(body);
  }
  async webSocketMessage(
    ws: WebSocket & { deserializeAttachment(): { name: string } },
    msg: string,
  ) {
    ws.send(
      JSON.stringify({
        msg,
        name: ws.deserializeAttachment().name,
        constructed: built.streamer,
        sockets: this.ctx.getWebSockets().length,
      }),
    );
  }
}

let sqlite3: unknown;
const runtimes: CellRuntime[] = [];
async function runtime(hibernateAfterMs?: number | false): Promise<CellRuntime> {
  sqlite3 ??= await (sqlite3InitModule as unknown as (o: object) => Promise<unknown>)({
    print() {},
    printErr() {},
  });
  const openSql = await sahpoolOpener(sqlite3 as never, {
    name: `hibernation-${crypto.randomUUID()}`,
  });
  for (const k of Object.keys(built)) built[k as keyof typeof built] = 0;
  Counter.alarms = [];
  const rt = createCellRuntime({
    worker: {
      Counter,
      Loader,
      Peer,
      Caller,
      Streamer,
      default: {
        fetch: (
          r: Request,
          env: { STREAMER: { getByName(n: string): { fetch(r: Request): Promise<Response> } } },
        ) => env.STREAMER.getByName("s").fetch(r),
      },
    } as never,
    durableObjects: {
      COUNTER: { className: "Counter" },
      LOADER: { className: "Loader" },
      PEER: { className: "Peer" },
      CALLER: { className: "Caller" },
      STREAMER: { className: "Streamer" },
    },
    openSql,
    ...(hibernateAfterMs === undefined ? {} : { hibernateAfterMs }),
  });
  runtimes.push(rt);
  return rt;
}
// biome-ignore lint/suspicious/noExplicitAny: stubs are untyped RPC proxies
const ns = (rt: CellRuntime, binding: string, name: string): any =>
  (rt.env[binding] as { getByName(n: string): unknown }).getByName(name);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Idle long enough for a 1 s timeout swept every second. */
const SHORT = 1_000;
const EVICTED = 2_300;

const scenarios: Record<string, () => Promise<unknown>> = {
  async defaultTimeout() {
    const rt = await runtime();
    const c = ns(rt, "COUNTER", "a");
    const first = await c.hit();
    await sleep(DEFAULT_HIBERNATE_AFTER_MS * 1.5 + 500);
    return { defaultMs: DEFAULT_HIBERNATE_AFTER_MS, first, second: await c.hit() };
  },
  async storage() {
    const rt = await runtime(SHORT);
    const c = ns(rt, "COUNTER", "a");
    const first = await c.hit();
    await sleep(EVICTED);
    const evicted = await c.hit();
    const off = await runtime(false);
    const o = ns(off, "COUNTER", "b");
    await o.hit();
    await sleep(EVICTED);
    return { first, evicted, off: await o.hit() };
  },
  async alarm() {
    const rt = await runtime(SHORT);
    const c = ns(rt, "COUNTER", "a");
    await c.arm(EVICTED + 1_000);
    await sleep(EVICTED);
    const beforeAlarm = { constructed: built.counter, alarms: Counter.alarms.length };
    for (let i = 0; i < 100 && !Counter.alarms.length; i++) await sleep(50);
    return { beforeAlarm, alarms: Counter.alarms };
  },
  async constructorAgain() {
    const rt = await runtime(SHORT);
    const l = ns(rt, "LOADER", "a");
    const first = await l.read();
    await sleep(EVICTED);
    return { first, woken: await Promise.all([l.read(), l.read()]), constructed: built.loader };
  },
  async webSockets() {
    const rt = await runtime(SHORT);
    const WS = createWebSocketClass((url, p) => rt.connectWebSocket(url, p));
    const ws = new WS("ws://h/ws?name=ada");
    const inbox: string[] = [];
    ws.onmessage = (e: MessageEvent) => inbox.push(String(e.data));
    await new Promise((r) => ws.addEventListener("open", r, { once: true }));
    const next = async () => {
      for (let i = 0; i < 400 && !inbox.length; i++) await sleep(5);
      return JSON.parse(inbox.shift() ?? "null");
    };
    ws.send("one");
    const one = await next();
    await sleep(EVICTED);
    ws.send("two");
    const two = await next();
    ws.close();
    return { one, two };
  },
  async inFlight() {
    const rt = await runtime(SHORT);
    const c = ns(rt, "COUNTER", "a");
    let release!: () => void;
    Counter.held = new Promise<void>((r) => (release = r));
    const held = c.hold();
    await sleep(EVICTED);
    release();
    const memory = await held;
    return { memory, after: await c.hit() };
  },
  async stream() {
    const rt = await runtime(SHORT);
    const count = async () => (await rt.fetch(new Request("http://h/count"))).text();
    const res = await rt.fetch(new Request("http://h/stream"));
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    Streamer.controller?.enqueue(new TextEncoder().encode("a"));
    const chunk = new TextDecoder().decode((await reader.read()).value);
    await sleep(EVICTED);
    const whileStreaming = await count();
    Streamer.controller?.close();
    const done = (await reader.read()).done;
    await sleep(EVICTED);
    return { chunk, whileStreaming, done, afterStream: await count() };
  },
  async rpc() {
    const rt = await runtime(SHORT);
    const caller = ns(rt, "CALLER", "c");
    const first = await caller.relay();
    // The caller is kept busy; the peer stays idle and is evicted.
    for (let t = 0; t < EVICTED; t += 300) {
      await caller.touch();
      await sleep(300);
    }
    return { first, woken: await caller.relay() };
  },
};

self.onmessage = async (e: MessageEvent) => {
  const port = e.ports[0] as MessagePort;
  try {
    const v = await scenarios[e.data.scenario as string]();
    port.postMessage({ ok: true, v });
  } catch (err) {
    port.postMessage({ ok: false, error: String((err as Error)?.stack ?? err) });
  } finally {
    for (const rt of runtimes.splice(0)) await rt.close().catch(() => {});
  }
};
