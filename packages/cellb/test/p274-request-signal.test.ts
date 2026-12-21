// An incoming request's `signal`, as workerd's compatibility flags make it, judged by
// `workerd serve` itself on the same raw requests, and by `cellb serve` in both storage formats:
//   - `enable_request_signal` (on from compatibility date 2026-11-17, off with
//     `disable_request_signal`): it aborts when the client resets the connection before its
//     answer, with `AbortError: The client has disconnected` (a DOMException, code 20). A FIN is
//     a half-close, not a disconnect: the answer still goes, and the signal stays. Without the
//     flag it never aborts so.
//   - `request_signal_passthrough` (by flag): a subrequest made with the request takes it
//     (`fetch(new Request(url, request))`, `{ signal: request.signal }`, a copy's or a clone's
//     signal); without it they do not, and the subrequest is answered. `AbortSignal.any()` of it
//     is a signal of the Worker's own, which a subrequest takes either way.
// A ServiceWorker's page request (the browser host) gets the same signal when its transport
// gives up on it (`cellsHttpHandler`).
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { type AddressInfo, connect, createServer as netServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import workerdBinary from "workerd";
import { cellsHttpHandler, createCellRuntime, memoryObjectStore } from "../src/index.js";
import { nodeSqliteOpener, PRIVATE_NETWORK, startFleetNode } from "../src/node.js";

const bin =
  typeof workerdBinary === "string"
    ? workerdBinary
    : (workerdBinary as unknown as { default: string }).default;

/** How long `/hold` and `/pass` keep the client waiting before they answer. */
const HOLD_MS = 2500;

const WORKER = `const held = new Map();
const BIG = "f".repeat(1 << 24);
const passed = new Map();
const describe = (s) => {
  if (!s) return "none";
  if (!s.aborted) return "not aborted";
  const r = s.reason;
  return \`aborted: \${Object.prototype.toString.call(r)} \${r?.name}: \${r?.message} (\${r?.code})\`;
};
const subrequest = (how, request, origin) =>
  how === "copy" ? fetch(new Request(origin, request))
  : how === "init" ? fetch(origin, { signal: request.signal })
  : how === "clone" ? fetch(new Request(origin, { signal: request.clone().signal }))
  : how === "new" ? fetch(new Request(origin, { signal: new Request(request).signal }))
  : fetch(origin, { signal: AbortSignal.any([request.signal]) });
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const id = url.searchParams.get("id");
    if (url.pathname === "/hold" || url.pathname === "/pass") {
      held.set(id, request.signal);
      if (url.pathname === "/pass")
        ctx.waitUntil(
          subrequest(url.searchParams.get("how"), request, env.ORIGIN + "/slow")
            .then((r) => r.text())
            .then(
              (t) => passed.set(id, \`answered: \${t}\`),
              (e) => passed.set(id, \`\${Object.prototype.toString.call(e)} \${e?.name}: \${e?.message}\`),
            ),
        );
      await new Promise((r) => setTimeout(r, ${HOLD_MS}));
      return new Response("held\\n");
    }
    if (url.pathname === "/fixed" || url.pathname === "/js" || url.pathname === "/proxy") {
      held.set(id, request.signal);
      if (url.pathname === "/fixed") return new Response(BIG);
      if (url.pathname === "/proxy") return fetch(env.ORIGIN + "/big");
      let n = 0;
      const chunk = new TextEncoder().encode("j".repeat(1 << 16));
      return new Response(
        new ReadableStream({
          pull(c) {
            if (n++ < 256) c.enqueue(chunk);
            else c.close();
          },
        }),
      );
    }
    if (url.pathname === "/seen") return new Response(describe(held.get(id)));
    if (url.pathname === "/passed") return new Response(passed.get(id) ?? "pending");
    return new Response("up");
  },
};
`;

interface Flags {
  date: string;
  flags: string[];
  /** Whether workerd aborts the signal when the client goes away. */
  on: boolean;
  /** Whether a subrequest made with the request takes its signal. */
  passthrough: boolean;
}

const CONFIGS: Flags[] = [
  { date: "2026-11-16", flags: [], on: false, passthrough: false },
  { date: "2026-11-17", flags: [], on: true, passthrough: false },
  { date: "2026-11-17", flags: ["disable_request_signal"], on: false, passthrough: false },
  { date: "2026-11-16", flags: ["enable_request_signal"], on: true, passthrough: false },
  { date: "2026-11-17", flags: ["request_signal_passthrough"], on: true, passthrough: true },
];

const temps: string[] = [];
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

function project(c: Flags): string {
  const dir = mkdtempSync(join(tmpdir(), "p274-signal-"));
  temps.push(dir);
  writeFileSync(join(dir, "index.js"), WORKER);
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "signal",
      main: "index.js",
      compatibility_date: c.date,
      compatibility_flags: c.flags,
      vars: { ORIGIN: originUrl },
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
  close(): Promise<unknown>;
}

async function startWorkerd(c: Flags): Promise<Target> {
  const dir = project(c);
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
  compatibilityDate = "${c.date}",
  compatibilityFlags = [${c.flags.map((f) => `"${f}"`).join(", ")}],
  globalOutbound = "net",
  bindings = [ (name = "ORIGIN", text = "${originUrl}") ],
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
    await sleep(100);
  }
  return {
    port,
    close: async () => {
      const exited = new Promise((r) => proc.once("exit", r));
      proc.kill("SIGKILL");
      await exited;
    },
  };
}

const startCellb = (format: "workerd" | "celld") => async (c: Flags) => {
  const node = await startFleetNode({
    dir: project(c),
    store: memoryObjectStore(),
    node: "a".repeat(32),
    listen: "127.0.0.1:0",
    clusterKey: "k".repeat(64),
    network: PRIVATE_NETWORK,
    format,
  });
  return { port: Number(new URL(node.url).port), close: () => node.close() };
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The subrequests' server: it answers after the client went away; `/big` streams 16 MiB.
let origin: Server;
let originUrl = "";
beforeAll(async () => {
  origin = createServer((req, res) => {
    if (req.url !== "/big") return void setTimeout(() => res.end("late"), 400);
    let n = 0;
    const more = () => {
      while (n < 256) {
        n++;
        if (!res.write("p".repeat(1 << 16))) return void res.once("drain", more);
      }
      res.end();
    };
    more();
  });
  await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
  originUrl = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => origin.close(() => r())));

const text = async (port: number, path: string) =>
  (await fetch(`http://127.0.0.1:${port}${path}`)).text();

/**
 * Sends `path` on a raw connection and goes away while it is held: `rst` resets the connection,
 * `fin` closes it (a FIN, which the server reads as a half-close).
 */
async function leave(port: number, path: string, how: "rst" | "fin"): Promise<void> {
  const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
  socket.on("error", () => {});
  await new Promise<void>((r) => socket.once("connect", () => r()));
  socket.write(`GET ${path} HTTP/1.1\r\nHost: signal\r\n\r\n`);
  await sleep(150);
  if (how === "rst") socket.resetAndDestroy();
  else socket.destroy();
}

/** What `/seen` says once it says `want`, or after a while. */
async function seen(port: number, id: string, want: string): Promise<string> {
  let got = "";
  for (let i = 0; i < 40; i++) {
    got = await text(port, `/seen?id=${id}`);
    if (got === want) break;
    await sleep(25);
  }
  return got;
}

/** What `/passed` says once the subrequest settled. */
async function passed(port: number, id: string): Promise<string> {
  let got = "pending";
  for (let i = 0; i < 120 && got === "pending"; i++) {
    await sleep(25);
    got = await text(port, `/passed?id=${id}`);
  }
  return got;
}

const ABORTED = "aborted: [object DOMException] AbortError: The client has disconnected (20)";
const SUBREQUEST_ABORTED = "[object DOMException] AbortError: The client has disconnected";
const HOWS = ["copy", "init", "clone", "new", "any"] as const;

/** What `c` makes of each way a client goes away. */
function expected(c: Flags) {
  return {
    fin: "not aborted",
    rst: c.on ? ABORTED : "not aborted",
    subrequests: Object.fromEntries(
      HOWS.map((how) => [
        how,
        c.on && (c.passthrough || how === "any") ? SUBREQUEST_ABORTED : "answered: late",
      ]),
    ),
  };
}

/** What `target` makes of each way a client goes away, its requests sent at once. */
async function observed(port: number, c: Flags) {
  const tag = `${c.date}-${c.flags.join("+")}`;
  const [fin, rst, ...subrequests] = await Promise.all([
    (async () => {
      await leave(port, `/hold?id=fin-${tag}`, "fin");
      // Well before the handler answers: a FIN is no disconnect.
      await sleep(700);
      return seen(port, `fin-${tag}`, "not aborted");
    })(),
    (async () => {
      await leave(port, `/hold?id=rst-${tag}`, "rst");
      await sleep(700);
      return seen(port, `rst-${tag}`, expected(c).rst);
    })(),
    ...HOWS.map(async (how) => {
      const id = `${how}-${tag}`;
      await leave(port, `/pass?how=${how}&id=${id}`, "rst");
      return [how, await passed(port, id)] as const;
    }),
  ]);
  return { fin, rst, subrequests: Object.fromEntries(subrequests) };
}

describe("P274 an incoming request's signal, by compatibility date and flag, as workerd serve", () => {
  const targets: [string, (c: Flags) => Promise<Target>][] = [
    ["workerd serve (the judge)", startWorkerd],
    ["cellb serve, workerd format", startCellb("workerd")],
    ["cellb serve, celld format", startCellb("celld")],
  ];
  for (const [name, start] of targets)
    describe(name, () => {
      it.each(CONFIGS.map((c) => [`${c.date} [${c.flags.join(", ")}]`, c] as const))(
        "%s",
        async (_, c) => {
          const target = await start(c);
          try {
            expect(await observed(target.port, c)).toEqual(expected(c));
          } finally {
            await target.close();
          }
        },
        30_000,
      );
    });
});

/**
 * Sends `path` on a raw connection, reads the first bytes of its answer, stops reading while the
 * rest is on its way, then resets the connection.
 */
async function leaveWhileAnswered(port: number, path: string): Promise<void> {
  const socket = connect({ port, host: "127.0.0.1" });
  socket.on("error", () => {});
  let got = 0;
  socket.on("data", (b: Buffer) => {
    got += b.length;
    if (got > 1 << 16) socket.pause();
  });
  await new Promise<void>((r) => socket.once("connect", () => r()));
  socket.write(`GET ${path} HTTP/1.1\r\nHost: signal\r\n\r\n`);
  for (let i = 0; i < 100 && got <= 1 << 16; i++) await sleep(20);
  await sleep(300);
  socket.resetAndDestroy();
}

describe("P274 a request whose client goes away while its answer goes (enable_request_signal)", () => {
  const on = CONFIGS[1] as Flags;
  // workerd's handler is done once its answer is a body workerd writes itself (bytes, another
  // server's answer): only a body the Worker streams keeps the request running.
  const want = { fixed: "not aborted", js: ABORTED, proxy: "not aborted" };
  const targets: [string, (c: Flags) => Promise<Target>][] = [
    ["workerd serve (the judge)", startWorkerd],
    ["cellb serve, workerd format", startCellb("workerd")],
    ["cellb serve, celld format", startCellb("celld")],
  ];
  it.each(targets)(
    "%s",
    async (_, start) => {
      const target = await start(on);
      try {
        const got = Object.fromEntries(
          await Promise.all(
            (["fixed", "js", "proxy"] as const).map(async (path) => {
              await leaveWhileAnswered(target.port, `/${path}?id=gone-${path}`);
              await sleep(600);
              return [path, await seen(target.port, `gone-${path}`, want[path])] as const;
            }),
          ),
        );
        expect(got).toEqual(want);
      } finally {
        await target.close();
      }
    },
    30_000,
  );
});

describe("P274 a page's request through a ServiceWorker (the browser host)", () => {
  const worker = (log: string[]) => ({
    default: {
      async fetch(request: Request) {
        const { signal } = request;
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
          setTimeout(resolve, 600);
        });
        const r = signal.reason as DOMException | undefined;
        log.push(
          signal.aborted
            ? `aborted: ${Object.prototype.toString.call(r)} ${r?.name}: ${r?.message} (${r?.code})`
            : "not aborted",
        );
        return new Response("done");
      },
    },
  });
  for (const enabled of [true, false])
    it(`aborts when its transport gives up on it, with workerd's reason: ${enabled ? "with" : "without"} enable_request_signal`, async () => {
      const log: string[] = [];
      const runtime = createCellRuntime({
        worker: worker(log),
        openSql: nodeSqliteOpener(),
        requestSignal: { enabled },
      });
      try {
        const gone = new AbortController();
        const answer = cellsHttpHandler(runtime)(
          new Request("http://page.test/", { signal: gone.signal }),
        );
        await sleep(50);
        gone.abort(new Error("the exchange was abandoned"));
        await answer.catch(() => {});
        for (let i = 0; i < 40 && !log.length; i++) await sleep(25);
        expect(log).toEqual([enabled ? ABORTED : "not aborted"]);
      } finally {
        await runtime.close();
      }
    });
});
