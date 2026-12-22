// A client that goes away before its answer ends the request's work as workerd's IoContext
// teardown does (io/worker-entrypoint.c++, io/io-context.c++; statewalker/cellb.dev#547), judged
// by `workerd serve` itself: the request is no longer waited for, so what its handler does after
// that is never reported; once the event's `waitUntil()` work is done, its pending subrequests and
// timers are cancelled, and nothing of it runs again. A Durable Object's request it waits on sees
// its client go away (its signal aborts with workerd's reason), and goes on with its own work.
// This happens whether or not `enable_request_signal` aborts `request.signal`.
//
// Each case sends one request on its own connection, resets it once the Worker's first
// subrequest reached the observer below, and reads what reached the observer after that.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { type AddressInfo, connect, createServer as netServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import workerdBinary from "workerd";
import { memoryObjectStore } from "../src/index.js";
import { PRIVATE_NETWORK, startFleetNode } from "../src/node.js";

const bin =
  typeof workerdBinary === "string"
    ? workerdBinary
    : (workerdBinary as unknown as { default: string }).default;

const WORKER = `import { DurableObject } from "cloudflare:workers";

const later = (ms) => new Promise((r) => setTimeout(r, ms));
const observer = (url) => {
  const u = new URL(url);
  const o = u.searchParams.get("o");
  const id = u.searchParams.get("id");
  return {
    beacon: (t) => fetch(o + "/beacon?id=" + id + "&t=" + encodeURIComponent(t)).then((r) => r.text()).catch(() => {}),
    slow: (ms, from) => fetch(o + "/slow?id=" + id + "&ms=" + ms + "&from=" + from),
  };
};

export class Obj extends DurableObject {
  async fetch(request) {
    const { beacon, slow } = observer(request.url);
    request.signal.addEventListener("abort", () => beacon("object: abort, " + request.signal.reason?.message));
    setTimeout(() => beacon("object: timer 500"), 500);
    const r = await slow(1000, "object");
    await r.text();
    beacon("object: answered");
    return new Response("from the object");
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { beacon, slow } = observer(request.url);
    const wu = Number(url.searchParams.get("wu") ?? 0);
    if (wu) ctx.waitUntil(later(wu).then(() => beacon("waitUntil " + wu)));
    if (url.pathname === "/work") {
      if (wu) request.signal.addEventListener("abort", () => beacon("abort"));
      const awu = Number(url.searchParams.get("abortwu") ?? 0);
      if (awu)
        request.signal.addEventListener("abort", () => {
          beacon("abort");
          ctx.waitUntil(later(awu).then(() => beacon("abort's waitUntil " + awu)));
        });
      setTimeout(() => beacon("timer 500"), 500);
      setTimeout(() => beacon("timer 1500"), 1500);
      const interval = setInterval(() => beacon("interval 700"), 700);
      try {
        const r = await slow(60000, "worker");
        await r.text();
        beacon("subrequest answered");
      } catch (e) {
        beacon("subrequest threw " + e.name);
      }
      clearInterval(interval);
      return new Response("done");
    }
    if (url.pathname === "/object") {
      const stub = env.OBJ.getByName("a");
      try {
        const r = await (url.searchParams.get("how") === "request" ? stub.fetch(request) : stub.fetch(request.url));
        await r.text();
        beacon("object answered");
      } catch (e) {
        beacon("object threw " + e.name);
      }
      return new Response("done");
    }
    if (url.pathname === "/late") {
      await slow(300, "worker").then((r) => r.text());
      await beacon("about to fail");
      if (url.searchParams.get("fail") === "answer") return "not a Response";
      throw new Error("late failure");
    }
    return new Response("ok");
  },
};
`;

const temps: string[] = [];
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

/** The project, with compatibility flags of its own (`flags`). */
function project(flags: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "p547-"));
  temps.push(dir);
  writeFileSync(join(dir, "index.js"), WORKER);
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "p547",
      main: "index.js",
      compatibility_date: "2026-12-17",
      compatibility_flags: flags,
      durable_objects: { bindings: [{ name: "OBJ", class_name: "Obj" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Obj"] }],
    }),
  );
  return dir;
}

const freePort = () =>
  new Promise<number>((res) => {
    const s = netServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => res(port));
    });
  });

interface Target {
  port: number;
  /** What the server logged while `fn` ran. */
  logged(fn: () => Promise<void>): Promise<string>;
  close(): Promise<unknown>;
}

/** `workerd serve` on the project, which may reach the observer on 127.0.0.1. */
async function startWorkerd(flags: string[]): Promise<Target> {
  const dir = project(flags);
  const port = await freePort();
  writeFileSync(
    join(dir, "config.capnp"),
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .mainWorker),
    (name = "net", network = (allow = ["public", "private", "local"])),
  ],
  sockets = [ ( name = "http", address = "127.0.0.1:${port}", http = (), service = "main" ) ],
);
const mainWorker :Workerd.Worker = (
  modules = [ (name = "index.js", esModule = embed "index.js") ],
  compatibilityDate = "2026-12-17",
  compatibilityFlags = [${flags.map((f) => JSON.stringify(f)).join(", ")}],
  globalOutbound = "net",
  bindings = [ (name = "OBJ", durableObjectNamespace = "Obj") ],
  durableObjectNamespaces = [ (className = "Obj", uniqueKey = "obj-key", enableSql = true) ],
  durableObjectStorage = (inMemory = void),
);
`,
  );
  const proc: ChildProcess = spawn(bin, ["serve", "config.capnp"], {
    cwd: dir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  proc.stdout?.on("data", (b: Buffer) => (output += b));
  proc.stderr?.on("data", (b: Buffer) => (output += b));
  for (let i = 0; ; i++) {
    const up = await new Promise<boolean>((res) => {
      const s = connect(port, "127.0.0.1", () => (s.destroy(), res(true)));
      s.on("error", () => res(false));
    });
    if (up) break;
    if (i > 300 || proc.exitCode !== null) throw new Error(`workerd did not start: ${output}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    port,
    async logged(fn) {
      const from = output.length;
      await fn();
      return output.slice(from);
    },
    async close() {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      const exited = new Promise((r) => proc.once("exit", r));
      proc.kill("SIGKILL");
      await exited;
    },
  };
}

/** `cellb serve` (a fleet node) on the project, in `format`; what it logs goes to stderr. */
async function startCellb(flags: string[], format: "workerd" | "celld"): Promise<Target> {
  const node = await startFleetNode({
    dir: project(flags),
    store: memoryObjectStore(),
    node: "a".repeat(32),
    listen: "127.0.0.1:0",
    clusterKey: "k".repeat(64),
    network: PRIVATE_NETWORK,
    format,
  });
  return {
    port: Number(new URL(node.url).port),
    async logged(fn) {
      let text = "";
      const write = process.stderr.write;
      process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
        text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
        return (write as (...a: unknown[]) => boolean).call(process.stderr, chunk, ...rest);
      }) as typeof process.stderr.write;
      try {
        await fn();
      } finally {
        process.stderr.write = write;
      }
      return text;
    },
    close: () => node.close(),
  };
}

// The observer the Worker's subrequests reach: `/slow` holds its answer `ms` milliseconds (a
// connection closed before is a cancelled subrequest), `/beacon` notes what the Worker says. Each
// case reads the events of its own id, timed from its client's reset.
interface Event {
  id: string;
  at: number;
  what: string;
}
const events: Event[] = [];
const resets = new Map<string, number>();
let observer: Server;
let o = "";
beforeAll(async () => {
  observer = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://observer");
    const id = u.searchParams.get("id") ?? "";
    const note = (what: string) => events.push({ id, at: Date.now(), what });
    if (u.pathname === "/slow") {
      const from = u.searchParams.get("from");
      note(`subrequest of the ${from}`);
      const timer = setTimeout(() => res.end("slow"), Number(u.searchParams.get("ms")));
      res.on("close", () => {
        if (res.writableFinished) return;
        clearTimeout(timer);
        note(`subrequest of the ${from} cancelled`);
      });
      return;
    }
    note(u.searchParams.get("t") ?? "");
    res.end("noted");
  });
  await new Promise<void>((r) => observer.listen(0, "127.0.0.1", r));
  o = `http://127.0.0.1:${(observer.address() as AddressInfo).port}`;
});
afterAll(() => {
  observer.closeAllConnections();
  return new Promise<void>((r) => observer.close(() => r()));
});

let ids = 0;

/**
 * Sends `path` on a connection of its own and resets it once the Worker's first subrequest
 * reached the observer (or, with `keep`, reads its answer instead); then waits `ms` and gives
 * the events of the request, each `[the time since the reset, to the nearest quarter of a
 * second, what]`, and the answer's status line, if one came.
 */
async function run(
  port: number,
  path: string,
  { ms = 2000, keep = false } = {},
): Promise<{ events: [number, string][]; status?: string }> {
  const id = String(++ids);
  const sep = path.includes("?") ? "&" : "?";
  const target = `${path}${sep}o=${encodeURIComponent(o)}&id=${id}`;
  const socket = connect(port, "127.0.0.1", () =>
    socket.write(`GET ${target} HTTP/1.1\r\nHost: p547\r\n\r\n`),
  );
  let got = "";
  socket.on("data", (b: Buffer) => (got += b.toString("latin1")));
  socket.on("error", () => {});
  for (let i = 0; !events.some((e) => e.id === id); i++) {
    if (i > 500) throw new Error(`no subrequest came for ${path}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  const reset = Date.now();
  resets.set(id, reset);
  if (!keep) socket.resetAndDestroy();
  await new Promise((r) => setTimeout(r, ms));
  if (keep) socket.destroy();
  const status = got ? got.slice(0, got.indexOf("\r\n")) : undefined;
  return {
    events: events
      .filter((e) => e.id === id)
      .map((e) => [Math.max(0, Math.round((e.at - reset) / 250)) * 250, e.what]),
    ...(status === undefined ? {} : { status }),
  };
}

describe("P547 a client that goes away ends its request's work, as workerd serve", () => {
  const targets: [string, (flags: string[]) => Promise<Target>][] = [
    ["workerd serve (the judge)", startWorkerd],
    ["cellb serve, workerd format", (flags) => startCellb(flags, "workerd")],
    ["cellb serve, celld format", (flags) => startCellb(flags, "celld")],
  ];
  for (const [name, start] of targets)
    describe(name, () => {
      let target: Target;
      let plain: Target;
      beforeAll(async () => {
        target = await start([]);
        plain = await start(["disable_request_signal"]);
      }, 60_000);
      afterAll(async () => {
        await target?.close();
        await plain?.close();
      });

      it("cancels its subrequest and timers at once, with no waitUntil() work", async () => {
        expect(await run(target.port, "/work")).toEqual({
          events: [
            [0, "subrequest of the worker"],
            [0, "subrequest of the worker cancelled"],
          ],
        });
      }, 10_000);

      it("lets them run until its waitUntil() work is done, then cancels them", async () => {
        const expected = (abort: boolean) => ({
          events: [
            [0, "subrequest of the worker"],
            ...(abort ? [[0, "abort"]] : []),
            [500, "timer 500"],
            [750, "interval 700"],
            [1000, "waitUntil 1000"],
            [1000, "subrequest of the worker cancelled"],
          ],
        });
        expect(await run(target.port, "/work?wu=1000")).toEqual(expected(true));
        // Without `enable_request_signal`, the same, the signal left alone.
        expect(await run(plain.port, "/work?wu=1000")).toEqual(expected(false));
      }, 10_000);

      it("waits for the waitUntil() work its signal's listeners add", async () => {
        expect(await run(target.port, "/work?abortwu=1000")).toEqual({
          events: [
            [0, "subrequest of the worker"],
            [0, "abort"],
            [500, "timer 500"],
            [750, "interval 700"],
            [1000, "abort's waitUntil 1000"],
            [1000, "subrequest of the worker cancelled"],
          ],
        });
      }, 10_000);

      it.each(["url", "request"])(
        "cancels its wait for a Durable Object (stub.fetch(%s)), which goes on",
        async (how) => {
          const expected = (abort: boolean) => ({
            events: [
              [0, "subrequest of the object"],
              ...(abort ? [[0, "object: abort, The client has disconnected"]] : []),
              [500, "object: timer 500"],
              [1000, "object: answered"],
            ],
          });
          expect(await run(target.port, `/object?how=${how}`, { ms: 1500 })).toEqual(
            expected(true),
          );
          // Without `enable_request_signal`, the object's signal is left alone.
          expect(await run(plain.port, `/object?how=${how}`, { ms: 1500 })).toEqual(
            expected(false),
          );
        },
        10_000,
      );

      it.each(["throws", "answer"])(
        "does not report what its handler does after it (%s)",
        async (fail) => {
          let result: Awaited<ReturnType<typeof run>> | undefined;
          const log = await target.logged(async () => {
            result = await run(target.port, `/late?wu=1000&fail=${fail}`, { ms: 1250 });
          });
          expect([result, /late failure|did not resolve to 'Response'/.test(log)]).toEqual([
            {
              events: [
                [0, "subrequest of the worker"],
                [250, "about to fail"],
                [1000, "waitUntil 1000"],
              ],
            },
            false,
          ]);
        },
        10_000,
      );

      it("reports it when the client is still there", async () => {
        let result: Awaited<ReturnType<typeof run>> | undefined;
        const log = await target.logged(async () => {
          result = await run(target.port, "/late?fail=throws", { ms: 750, keep: true });
        });
        expect([result, /late failure/.test(log)]).toEqual([
          {
            events: [
              [0, "subrequest of the worker"],
              [250, "about to fail"],
            ],
            status: "HTTP/1.1 500 Internal Server Error",
          },
          true,
        ]);
      }, 10_000);
    });
});
