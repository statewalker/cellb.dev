// Hibernation is on by default (statewalker/cellb.dev#435): an idle object is evicted after
// DEFAULT_HIBERNATE_AFTER_MS and comes back on its next event, as on workerd. These tests drive
// the runtime's own idle sweep with a fake clock (no hibernateIdle() by hand).
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  CellsResponse,
  createCellRuntime,
  createWebSocketClass,
  DEFAULT_HIBERNATE_AFTER_MS,
  DurableObject,
  WebSocketPair,
} from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";
import { FakeClock } from "./fake-clock.js";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

const counts = { counter: 0, bcw: 0, peer: 0, caller: 0, streamer: 0 };

/** Keeps a counter in memory, in KV and in SQL: only the memory one is reset by eviction. */
class Counter extends DurableObject {
  memory = 0;
  constructor(ctx: any, env: any) {
    super(ctx, env);
    counts.counter++;
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS hits (n INTEGER)");
  }
  async hit() {
    this.memory++;
    const kv = ((await this.ctx.storage.get<number>("kv")) ?? 0) + 1;
    await this.ctx.storage.put("kv", kv);
    this.ctx.storage.sql.exec("INSERT INTO hits VALUES (?)", kv);
    const sql = this.ctx.storage.sql.exec("SELECT count(*) AS c FROM hits").one().c as number;
    return { memory: this.memory, kv, sql, constructed: counts.counter };
  }
  async arm(at: number) {
    this.memory++;
    await this.ctx.storage.setAlarm(at);
  }
  static alarms: { memory: number; kv: number | undefined }[] = [];
  async alarm() {
    Counter.alarms.push({ memory: this.memory, kv: await this.ctx.storage.get<number>("kv") });
  }
  /** Holds the event open until `release()` is called. */
  static held?: Promise<void>;
  /** Answers at once, and goes on in `waitUntil()`. */
  goOn() {
    this.ctx.waitUntil(Counter.held as Promise<void>);
    return ++this.memory;
  }
  /** Goes on for ever, and resets itself. */
  abandon() {
    this.ctx.waitUntil(new Promise(() => {}));
    (this.ctx as any).abort("reset");
  }
  /** What a Worker in plain JavaScript may do. */
  waitForNothing() {
    try {
      this.ctx.waitUntil(undefined as never);
    } catch {
      // no promise
    }
  }
  async hold() {
    this.memory++;
    await Counter.held;
    return this.memory;
  }
}

/** Loads its state in the constructor under blockConcurrencyWhile. */
class Loader extends DurableObject {
  loaded: number | undefined;
  constructor(ctx: any, env: any) {
    super(ctx, env);
    counts.bcw++;
    ctx.blockConcurrencyWhile(async () => {
      await new Promise((r) => setTimeout(r, 20));
      this.loaded = (((await ctx.storage.get("boots")) as number | undefined) ?? 0) + 1;
      await ctx.storage.put("boots", this.loaded);
    });
  }
  async read() {
    return this.loaded;
  }
}

/** The target of a stub held by Caller. */
class Peer extends DurableObject {
  memory = 0;
  constructor(ctx: any, env: any) {
    super(ctx, env);
    counts.peer++;
  }
  async inc() {
    this.memory++;
    const n = ((await this.ctx.storage.get<number>("n")) ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    return { n, memory: this.memory, constructed: counts.peer };
  }
}

/** Holds a stub of Peer in memory across its calls. */
class Caller extends DurableObject {
  peer: any;
  constructor(ctx: any, env: any) {
    super(ctx, env);
    counts.caller++;
    this.peer = env.PEER.getByName("p");
  }
  async touch() {
    return counts.caller;
  }
  async relay() {
    return { ...(await this.peer.inc()), caller: counts.caller };
  }
}

/** Streams a response body that the test ends. */
class Streamer extends DurableObject {
  static controller?: ReadableStreamDefaultController<Uint8Array>;
  constructor(ctx: any, env: any) {
    super(ctx, env);
    counts.streamer++;
  }
  async fetch(req: Request) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment({ name: url.searchParams.get("name") });
      return new CellsResponse(null, { status: 101, webSocket: pair[0] });
    }
    if (url.pathname === "/count") return new CellsResponse(String(counts.streamer));
    if (url.pathname === "/locked") {
      const res = new Response("hello");
      res.body?.getReader(); // locked by the object itself
      return res;
    }
    if (url.pathname === "/hello") return new Response("hello");
    const body = new ReadableStream<Uint8Array>({
      start: (c) => {
        Streamer.controller = c;
      },
    });
    return new CellsResponse(body);
  }
  async webSocketMessage(ws: any, msg: string) {
    ws.send(
      JSON.stringify({
        msg,
        name: ws.deserializeAttachment().name,
        constructed: counts.streamer,
        sockets: this.ctx.getWebSockets().length,
      }),
    );
  }
}

/**
 * Lets the input gate of the last event reopen: it reopens on a real macrotask, which the fake
 * clock's advance() does not wait for (as p07i's hibernateWhenIdle does).
 */
const settle = () => new Promise((r) => setTimeout(r, 5));

/** Advances the fake clock once the last event has settled. */
const idleFor = async (clock: FakeClock, ms: number) => {
  await settle();
  await clock.advance(ms);
};

const setup = (opts: { hibernateAfterMs?: number | false } = {}) => {
  const clock = new FakeClock(Date.now());
  const rt = createCellRuntime({
    worker: {
      Counter,
      Loader,
      Peer,
      Caller,
      Streamer,
      default: { fetch: (r: Request, env: any) => env.STREAMER.getByName("s").fetch(r) },
    },
    durableObjects: {
      COUNTER: { className: "Counter" },
      LOADER: { className: "Loader" },
      PEER: { className: "Peer" },
      CALLER: { className: "Caller" },
      STREAMER: { className: "Streamer" },
    },
    openSql: nodeSqliteOpener(),
    clock,
    ...("hibernateAfterMs" in opts ? { hibernateAfterMs: opts.hibernateAfterMs } : {}),
  });
  const ns = (b: string) => rt.env[b] as any;
  return { rt, clock, ns };
};

const reset = () => {
  for (const k of Object.keys(counts)) counts[k as keyof typeof counts] = 0;
  Counter.alarms = [];
  Counter.held = undefined;
  Streamer.controller = undefined;
};

describe("P07l hibernation on by default", () => {
  it("the default idle timeout is 10 s, as workerd's", () => {
    expect(DEFAULT_HIBERNATE_AFTER_MS).toBe(10_000);
  });

  it("waitUntil() work keeps the object in memory, as on workerd; the timeout counts from its end", async () => {
    reset();
    let release = () => {};
    Counter.held = new Promise((r) => {
      release = r;
    });
    const { rt, clock, ns } = setup();
    const c = ns("COUNTER").getByName("w");
    expect(await c.goOn()).toBe(1);
    await idleFor(clock, 10 * DEFAULT_HIBERNATE_AFTER_MS);
    expect(await c.hit()).toMatchObject({ memory: 2, constructed: 1 });
    await idleFor(clock, 10 * DEFAULT_HIBERNATE_AFTER_MS);
    release();
    await idleFor(clock, DEFAULT_HIBERNATE_AFTER_MS / 2);
    expect(await c.hit()).toMatchObject({ memory: 3, constructed: 1 });
    await idleFor(clock, 2 * DEFAULT_HIBERNATE_AFTER_MS);
    expect(await c.hit()).toMatchObject({ memory: 1, constructed: 2 });
    await rt.close();
  });

  it("waitUntil() work of an instance that was reset, or of no promise, keeps nothing in memory", async () => {
    reset();
    const { rt, clock, ns } = setup();
    await expect(ns("COUNTER").getByName("x").abandon()).rejects.toThrow("reset");
    expect(await ns("COUNTER").getByName("x").hit()).toMatchObject({ constructed: 2 });
    await ns("COUNTER").getByName("x").waitForNothing();
    await idleFor(clock, 2 * DEFAULT_HIBERNATE_AFTER_MS);
    expect(await ns("COUNTER").getByName("x").hit()).toMatchObject({ memory: 1, constructed: 3 });
    await rt.close();
  });

  it("an idle object is evicted after the default timeout: memory goes, KV and SQL stay", async () => {
    reset();
    const { rt, clock, ns } = setup();
    const c = ns("COUNTER").getByName("a");
    expect(await c.hit()).toEqual({ memory: 1, kv: 1, sql: 1, constructed: 1 });
    // Not yet: idle for less than the timeout.
    await idleFor(clock, DEFAULT_HIBERNATE_AFTER_MS - 2_000);
    expect(await c.hit()).toEqual({ memory: 2, kv: 2, sql: 2, constructed: 1 });
    // Idle past the timeout (plus one sweep period): evicted, then woken by the next call.
    await idleFor(clock, DEFAULT_HIBERNATE_AFTER_MS * 1.5 + 1);
    expect(await c.hit()).toEqual({ memory: 1, kv: 3, sql: 3, constructed: 2 });
    await rt.close();
  });

  it("hibernateAfterMs tunes the timeout, and false turns hibernation off", async () => {
    reset();
    const fast = setup({ hibernateAfterMs: 2_000 });
    const a = fast.ns("COUNTER").getByName("a");
    await a.hit();
    await idleFor(fast.clock, 3_001); // swept every second
    expect((await a.hit()).constructed).toBe(2);
    await fast.rt.close();

    reset();
    const off = setup({ hibernateAfterMs: false });
    const b = off.ns("COUNTER").getByName("b");
    await b.hit();
    await idleFor(off.clock, 3_600_000);
    expect(await b.hit()).toEqual({ memory: 2, kv: 2, sql: 2, constructed: 1 });
    await off.rt.close();
  });

  it("an alarm set before eviction fires and wakes the object", async () => {
    reset();
    const { rt, clock, ns } = setup();
    const c = ns("COUNTER").getByName("a");
    await c.hit();
    await c.arm(clock.now() + 60_000);
    await idleFor(clock, 30_000); // evicted by now
    expect(counts.counter).toBe(1);
    expect(Counter.alarms).toEqual([]);
    await idleFor(clock, 31_000);
    // A new instance ran the alarm: no memory of the old one, storage intact.
    expect(Counter.alarms).toEqual([{ memory: 0, kv: 1 }]);
    expect(counts.counter).toBe(2);
    await rt.close();
  });

  it("the constructor runs again on wake, and its blockConcurrencyWhile holds events back", async () => {
    reset();
    const { rt, clock, ns } = setup();
    const l = ns("LOADER").getByName("a");
    expect(await l.read()).toBe(1);
    await idleFor(clock, 20_000);
    // Two events at once on the evicted object: one construction, both see its loaded state.
    expect(await Promise.all([l.read(), l.read()])).toEqual([2, 2]);
    expect(counts.bcw).toBe(2);
    await rt.close();
  });

  it("hibernatable WebSockets stay open across eviction, with their attachments", async () => {
    reset();
    const { rt, clock } = setup();
    const WS = createWebSocketClass((url, p) => rt.connectWebSocket(url, p));
    const ws = new WS("ws://h/ws?name=ada");
    const inbox: string[] = [];
    ws.onmessage = (e: MessageEvent) => inbox.push(String(e.data));
    await new Promise((r) => ws.addEventListener("open", r, { once: true }));
    const next = async () => {
      for (let i = 0; i < 400 && !inbox.length; i++) await new Promise((r) => setTimeout(r, 5));
      return JSON.parse(inbox.shift()!);
    };
    ws.send("one");
    expect(await next()).toEqual({ msg: "one", name: "ada", constructed: 1, sockets: 1 });
    await idleFor(clock, 20_000);
    ws.send("two");
    expect(await next()).toEqual({ msg: "two", name: "ada", constructed: 2, sockets: 1 });
    ws.close();
    await rt.close();
  });

  it("an event in flight is never evicted, however long it runs", async () => {
    reset();
    const { rt, clock, ns } = setup();
    const c = ns("COUNTER").getByName("a");
    let release!: () => void;
    Counter.held = new Promise<void>((r) => (release = r));
    const held = c.hold();
    await idleFor(clock, 60_000);
    release();
    expect(await held).toBe(1);
    expect((await c.hit()).constructed).toBe(1); // the same instance
    await rt.close();
  });

  it("an alarm handler in flight is never evicted", async () => {
    reset();
    const { rt, clock, ns } = setup();
    const c = ns("COUNTER").getByName("a");
    let release!: () => void;
    Counter.held = new Promise<void>((r) => (release = r));
    const alarm = Counter.prototype.alarm;
    Counter.prototype.alarm = async function (this: Counter) {
      await Counter.held;
      return alarm.call(this);
    };
    try {
      await c.arm(clock.now() + 1_000);
      await idleFor(clock, 1_000); // the alarm starts and waits
      await idleFor(clock, 60_000);
      expect(counts.counter).toBe(1);
      release();
      await idleFor(clock, 1);
      expect(Counter.alarms).toEqual([{ memory: 1, kv: undefined }]);
    } finally {
      Counter.prototype.alarm = alarm;
    }
    await rt.close();
  });

  it("a response body still streaming keeps the object in memory", async () => {
    reset();
    const { rt, clock } = setup();
    const res = await rt.fetch(new Request("http://h/stream"));
    const reader = res.body!.getReader();
    Streamer.controller!.enqueue(new TextEncoder().encode("a"));
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("a");
    await idleFor(clock, 60_000);
    // Still the instance that writes the stream.
    expect(await (await rt.fetch(new Request("http://h/count"))).text()).toBe("1");
    Streamer.controller!.close();
    expect((await reader.read()).done).toBe(true);
    await idleFor(clock, 20_000);
    expect(await (await rt.fetch(new Request("http://h/count"))).text()).toBe("2");
    await rt.close();
  });

  it("a response dropped unread stops keeping its object in memory once it is collected", async () => {
    reset();
    const { rt, clock } = setup();
    await rt.fetch(new Request("http://h/stream")); // its body never read, the response dropped
    for (let i = 0; i < 5; i++) {
      gc();
      await new Promise((r) => setTimeout(r, 0));
    }
    await idleFor(clock, 60_000);
    // Evicted as an idle object is: the next request constructs it again.
    expect(await (await rt.fetch(new Request("http://h/count"))).text()).toBe("2");
    await rt.close();
  });

  it("a response whose body the object locked still comes back", async () => {
    reset();
    const { rt } = setup();
    const res = await Promise.race([
      rt.fetch(new Request("http://h/locked")),
      new Promise((r) => setTimeout(() => r("hang"), 2_000)),
    ]);
    expect(res).not.toBe("hang");
    expect((res as Response).status).toBe(200);
    await rt.close();
  });

  it("a Durable Object's response body is still a byte stream (BYOB reads)", async () => {
    reset();
    const { rt } = setup();
    const res = await rt.fetch(new Request("http://h/hello"));
    const reader = res.body!.getReader({ mode: "byob" });
    let text = "";
    for (;;) {
      const { done, value } = await reader.read(new Uint8Array(64));
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    expect(text).toBe("hello");
    await rt.close();
  });

  it("an RPC stub held by another object keeps working after its target was evicted and woken", async () => {
    reset();
    const { rt, clock, ns } = setup();
    const caller = ns("CALLER").getByName("c");
    expect(await caller.relay()).toEqual({ n: 1, memory: 1, constructed: 1, caller: 1 });
    // The peer stays idle, the caller is touched: only the peer is evicted.
    await idleFor(clock, 9_000);
    await caller.touch();
    await idleFor(clock, 7_000);
    expect(await caller.relay()).toEqual({ n: 2, memory: 1, constructed: 2, caller: 1 });
    await rt.close();
  });
});
