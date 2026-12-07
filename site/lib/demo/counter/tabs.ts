// The home page's demo across the tabs of this site: the counter Worker (project/src/index.ts)
// runs on CellB in one tab at a time, and every tab sends it requests and shows its answers.
//
// - Which tab runs it: the one that holds the Web Lock LOCK. When it closes, the lock passes to
//   another open tab, which starts the Worker from the same storage.
// - Where the counts live: each Counter's SQLite runs in memory (SQLite WASM), and every commit is
//   logged, before the answer leaves, to a celld bucket in this origin's IndexedDB (celldBucket on
//   idbObjectStore): a snapshot, then one LTX file per commit. A reload, or the next tab to run
//   the Worker, restores each Counter from there.
// - How tabs talk: a BroadcastChannel. A tab that does not run the Worker posts its request there;
//   the running tab answers it, and announces every new count to every tab, so each tab's cards
//   follow the others' clicks.
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import {
  type CellRuntime,
  celldBucket,
  createCellRuntime,
  wasmMemoryOpener,
} from "@statewalker/cellb";
import { idbObjectStore } from "@statewalker/cellb/browser";
import * as worker from "./project/src/index.ts";

/** What the Worker serves: `GET /?name=` reads a count, the others are `POST`. */
export type CounterOp = "get" | "increment" | "decrement" | "reset";

/** Storage names: v3 is the demo with increment, decrement and reset, kept in IndexedDB. */
const SCOPE = "cellb.dev:demo:counter:v3";
const LOCK = `${SCOPE}:runner`;
const BUCKET = `${SCOPE}:bucket`;

type Message =
  | { type: "request"; id: string; name: string; op: CounterOp }
  | { type: "answer"; id: string; n?: number; error?: string }
  | { type: "count"; name: string; n: number; op: CounterOp; id?: string }
  | { type: "runner" };

export interface CountEvent {
  name: string;
  n: number;
  op: CounterOp;
  /** Whether this tab sent the request. */
  mine: boolean;
}

export interface CounterTabs {
  /** Sends one request to the Worker, through whichever tab runs it; resolves to the new count. */
  send(name: string, op: CounterOp): Promise<number>;
  /** Every count any tab got from the Worker (reads included). */
  onCount(fn: (e: CountEvent) => void): () => void;
  /** Called when this tab starts or stops running the Worker. */
  onRole(fn: (runsWorker: boolean) => void): () => void;
  close(): void;
}

const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

export function joinCounterTabs(): CounterTabs {
  const channel = new BroadcastChannel(SCOPE);
  const counts = new Set<(e: CountEvent) => void>();
  const roles = new Set<(runsWorker: boolean) => void>();
  const waiting = new Map<string, { resolve(n: number): void; reject(e: Error): void }>();
  const stop = new AbortController();
  let runtime: Promise<CellRuntime> | undefined; // while this tab runs the Worker
  let closed = false;
  const answered = new Map<string, Promise<number>>(); // by request id, while this tab runs it
  const sent = new Set<string>(); // the ids of this tab's requests that wait for an answer

  const emit = (e: CountEvent) => {
    for (const fn of counts) fn(e);
  };

  /** One request to the Worker running in this tab. */
  const run = async (name: string, op: CounterOp, id?: string): Promise<number> => {
    if (!runtime) throw new Error("this tab does not run the Worker");
    const rt = await runtime;
    const url = `http://counter.local/${op === "get" ? "" : op}?name=${encodeURIComponent(name)}`;
    const res = await rt.fetch(new Request(url, { method: op === "get" ? "GET" : "POST" }));
    if (!res.ok) throw new Error(`${op} ${name}: ${res.status} ${await res.text()}`);
    const { n } = (await res.json()) as { n: number };
    channel.postMessage({ type: "count", name, n, op, id } satisfies Message);
    return n;
  };

  channel.onmessage = (e: MessageEvent<Message>) => {
    const m = e.data;
    // A count this tab asked for is shown once, from its answer.
    if (m.type === "count") {
      if (!(m.id && sent.has(m.id))) emit({ name: m.name, n: m.n, op: m.op, mine: false });
    } else if (m.type === "answer") {
      const w = waiting.get(m.id);
      if (!w) return;
      waiting.delete(m.id);
      if (m.error === undefined && m.n !== undefined) w.resolve(m.n);
      else w.reject(new Error(m.error ?? "no count in the answer"));
    } else if (m.type === "request" && runtime) {
      // A resent request (its tab heard no answer yet) gets the first one's answer.
      let answer = answered.get(m.id);
      if (!answer) {
        answer = run(m.name, m.op, m.id);
        answered.set(m.id, answer);
        // This tab's cards follow other tabs' requests too (a tab hears none of its own posts).
        answer.then(
          (n) => emit({ name: m.name, n, op: m.op, mine: false }),
          () => {},
        );
        for (const old of answered.keys()) {
          if (answered.size <= 200) break;
          answered.delete(old);
        }
      }
      answer.then(
        (n) => channel.postMessage({ type: "answer", id: m.id, n } satisfies Message),
        (err) =>
          channel.postMessage({
            type: "answer",
            id: m.id,
            error: String(err?.message ?? err),
          } satisfies Message),
      );
    } else if (m.type === "runner") {
      // A tab started running the Worker: requests that waited for one go to it now.
      for (const resend of pending.values()) resend();
    }
  };

  // Requests posted while no tab ran the Worker (one closing, the next starting): sent again
  // when a tab announces it runs it, and every second until then.
  const pending = new Map<string, () => void>();

  // The tab that gets the lock runs the Worker until it closes.
  navigator.locks
    .request(LOCK, { signal: stop.signal }, async () => {
      runtime = (async () =>
        createCellRuntime({
          worker,
          durableObjects: { COUNTER: { className: "Counter" } },
          openSql: wasmMemoryOpener(await sqlite3InitModule()),
          // One node name for every tab: only the lock's holder runs it, so the cells' owner is
          // the same node from one tab to the next. A tab that closes without closing the runtime
          // leaves its node lease behind; the next tab waits for it to expire, so it is short.
          storage: celldBucket(idbObjectStore(BUCKET), { node: "this-browser", leaseTtlMs: 5_000 }),
        }))();
      await runtime;
      for (const fn of roles) fn(true);
      channel.postMessage({ type: "runner" } satisfies Message);
      for (const resend of pending.values()) resend();
      await new Promise<void>((resolve) => stop.signal.addEventListener("abort", () => resolve()));
    })
    .catch(() => {}); // aborted: the page closed before it got the lock

  // A tab that closes or reloads closes the runtime too, as far as it gets: the lease it ends
  // lets the next tab start at once.
  // A page restored from the back/forward cache starts again.
  const onPageHide = () => {
    close();
    addEventListener("pageshow", (e) => e.persisted && location.reload(), { once: true });
  };
  addEventListener("pagehide", onPageHide);

  const send = async (name: string, op: CounterOp): Promise<number> => {
    if (closed) throw new Error("closed");
    let n: number;
    if (runtime) n = await run(name, op);
    else {
      const id = newId();
      sent.add(id);
      n = await new Promise<number>((resolve, reject) => {
        waiting.set(id, {
          resolve: (v) => {
            pending.delete(id);
            sent.delete(id);
            clearInterval(timer);
            resolve(v);
          },
          reject: (err) => {
            pending.delete(id);
            sent.delete(id);
            clearInterval(timer);
            reject(err);
          },
        });
        const post = () => {
          if (runtime) {
            // This tab took over meanwhile.
            waiting.delete(id);
            pending.delete(id);
            sent.delete(id);
            clearInterval(timer);
            run(name, op).then(resolve, reject);
          } else channel.postMessage({ type: "request", id, name, op } satisfies Message);
        };
        pending.set(id, post);
        // The running tab runs each request id once; only a request resent to the next tab after
        // the running one closed mid-request can run twice.
        const timer = setInterval(post, 1000);
        post();
      });
    }
    emit({ name, n, op, mine: true });
    return n;
  };

  return {
    send,
    onCount(fn) {
      counts.add(fn);
      return () => counts.delete(fn);
    },
    onRole(fn) {
      roles.add(fn);
      if (runtime) void runtime.then(() => fn(true));
      return () => roles.delete(fn);
    },
    close,
  };

  function close() {
    if (closed) return;
    removeEventListener("pagehide", onPageHide);
    closed = true;
    channel.close();
    for (const w of waiting.values()) w.reject(new Error("closed"));
    waiting.clear();
    const rt = runtime;
    runtime = undefined;
    // Close the runtime, then let the next tab take the lock.
    void (rt ? rt.then((r) => r.close()).catch(() => {}) : Promise.resolve()).finally(() =>
      stop.abort(),
    );
  }
}
