// What a fleet node (`cellb serve`, startFleetNode) writes on the wire, as workerd's HTTP server
// writes it (kj-hyper's `ResponseSender::send`, `Head`; statewalker/cellb.dev#535,
// statewalker/cellb.dev#536), in both storage formats, judged by `workerd serve` itself on the
// same raw requests:
//   - a client that half-closes after its request gets the whole answer, then the end of the
//     connection;
//   - the Worker's `Connection`, `Keep-Alive`, `TE`, `Trailer`, `Upgrade`, `Content-Length` and
//     `Transfer-Encoding` are not sent: the server frames the body itself, `Content-Length` for a
//     body of known length (bytes, text, a FixedLengthStream, a fetch() answer with one), chunked
//     for any other; none for 204 and 304, `Content-Length: 0` for 205; a HEAD answer announces
//     the length unless it is 0, or keeps the Worker's own `Content-Length`;
//   - `Connection: close` (last) when the client asked to close, and the connection ends after
//     the answer; none otherwise, and the connection stays; no `Date` the Worker did not set;
//   - an exception is a bare `500 Internal Server Error`, `Connection: close` (first), and the
//     connection ends; a body that fails drops the connection, before the head if it failed first;
//   - a WebSocket upgrade the Worker refuses gets its answer as any other, on a connection that
//     goes on serving, and any other upgrade is a plain request (statewalker/cellb.dev#546);
//   - a node that closes drains as workerd serve on SIGTERM (statewalker/cellb.dev#545);
//   - a body goes encoded as its Content-Encoding says (statewalker/cellb.dev#544).
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { type AddressInfo, connect, createServer as netServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, createGzip, gunzipSync, gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import workerdBinary from "workerd";
import { WebSocket } from "ws";
import { memoryObjectStore } from "../src/index.js";
import { type FleetNode, PRIVATE_NETWORK, startFleetNode } from "../src/node.js";

const bin =
  typeof workerdBinary === "string"
    ? workerdBinary
    : (workerdBinary as unknown as { default: string }).default;

/**
 * A Worker Loader's code (statewalker/cellb.dev#574): bytes it gzipped itself with
 * `encodeBody: "manual"`, a text its server encodes, and a plain text; the first also as an RPC
 * method's result.
 */
const LOADED_WIRE = `import { WorkerEntrypoint } from "cloudflare:workers";

const gzManual = async () => {
  const gzipped = await new Response(
    new Blob(["hello, loaded\\n"]).stream().pipeThrough(new CompressionStream("gzip")),
  ).arrayBuffer();
  return new Response(gzipped, { encodeBody: "manual", headers: { "content-encoding": "gzip" } });
};

export class Api extends WorkerEntrypoint {
  gzManual() {
    return gzManual();
  }
}

export default {
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/gz-manual") return gzManual();
    if (path === "/gz")
      return new Response("hello, loaded\\n", { headers: { "content-encoding": "gzip" } });
    if (path === "/own-headers")
      return new Response("hello, loaded\\n", {
        headers: { "content-encoding": "gzip", "x-cellb-body": "length=1;coded", "x-cellb-body-x": "y" },
      });
    return new Response("hello, loaded\\n");
  },
};`;

const WORKER = `import { DurableObject } from "cloudflare:workers";

const LOADED = ${JSON.stringify(LOADED_WIRE)};
const loaded = (env) =>
  env.LOADER.get("wire", () => ({
    compatibilityDate: "2026-01-01",
    mainModule: "w.js",
    modules: { "w.js": LOADED },
  }));
const later = (ms) => new Promise((r) => setTimeout(r, ms));
const contexts = new WeakMap();
let canceled = 0;
// The answers held while a node drains (statewalker/cellb.dev#545): how many /hold requests came,
// and what the "release" message of a WebSocket to /ws lets go.
let entered = 0;
let release;
let released = new Promise((r) => (release = r));
// What the Worker's end of each /ws-limit socket saw (statewalker/cellb.dev#580), by id.
const limits = new Map();

/** A body still being written when the handler returns. */
function streamed(text, ms = 20) {
  const { readable, writable } = new TransformStream();
  const w = writable.getWriter();
  (async () => {
    await later(ms);
    await w.write(new TextEncoder().encode(text));
    await w.close();
  })();
  return readable;
}

/** A FixedLengthStream of \`text\`, written after the handler returned. */
function fixed(text) {
  const bytes = new TextEncoder().encode(text);
  const { readable, writable } = new FixedLengthStream(bytes.byteLength);
  const w = writable.getWriter();
  (async () => {
    await later(20);
    await w.write(bytes);
    await w.close();
  })();
  return readable;
}

async function route(url, req, env) {
  switch (url.pathname) {
    case "/text":
      return new Response("hello\\n");
    case "/wait":
      await later(50);
      return new Response("waited\\n");
    case "/bytes":
      return new Response(new Uint8Array([104, 105, 10]));
    case "/json":
      return Response.json({ a: 1 });
    case "/empty":
      return new Response("");
    case "/null":
      return new Response(null);
    case "/fixed":
      return new Response(fixed("fixed\\n"));
    case "/fixed-short": {
      // 6 bytes of 10, then the end: the stream fails
      const { readable, writable } = new FixedLengthStream(10);
      const w = writable.getWriter();
      (async () => {
        await w.write(new TextEncoder().encode("short\\n"));
        await later(20);
        await w.close().catch(() => {});
      })();
      return new Response(readable);
    }
    case "/fixed-long": {
      // 8 bytes for 3, before the handler returns: the stream has failed already
      const { readable, writable } = new FixedLengthStream(3);
      const w = writable.getWriter();
      w.write(new TextEncoder().encode("toolong\\n")).catch(() => {});
      w.close().catch(() => {});
      return new Response(readable);
    }
    case "/stream":
      return new Response(streamed("streamed\\n"));
    case "/stream-now":
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("now\\n"));
            c.close();
          },
        }),
      );
    case "/stream-error": {
      const { readable, writable } = new TransformStream();
      const w = writable.getWriter();
      (async () => {
        await w.write(new TextEncoder().encode("part\\n"));
        await later(20);
        await w.abort(new Error("broken"));
      })();
      return new Response(readable);
    }
    case "/stream-error-now":
      return new Response(
        new ReadableStream({
          start(c) {
            c.error(new Error("broken"));
          },
        }),
      );
    case "/blob":
      return new Response(new Blob(["blob\\n"]));
    case "/blob-stream":
      return new Response(new Blob(["bstream\\n"]).stream());
    case "/form":
      return new Response(new URLSearchParams("a=1&b=2"));
    case "/s404":
      return new Response("missing\\n", { status: 404 });
    case "/fixed0": {
      const { readable, writable } = new FixedLengthStream(0);
      writable.close();
      return new Response(readable);
    }
    case "/stream-empty":
      return new Response(new ReadableStream({ start: (c) => c.close() }));
    case "/big":
      return new Response(new Uint8Array(1 << 19).fill(97));
    case "/big-stream": {
      let n = 0;
      return new Response(
        new ReadableStream({
          pull(c) {
            if (n++ === 8) return c.close();
            c.enqueue(new Uint8Array(1 << 16).fill(98));
          },
        }),
      );
    }
    case "/endless":
      return new Response(
        new ReadableStream({
          async pull(c) {
            await later(5);
            c.enqueue(new TextEncoder().encode("tick\\n"));
          },
          cancel() {
            canceled++;
          },
        }),
      );
    case "/canceled":
      return new Response(\`canceled: \${canceled}\\n\`);
    case "/s204":
      return new Response(null, { status: 204 });
    case "/s304":
      return new Response(null, { status: 304 });
    case "/s205":
      return new Response(null, { status: 205 });
    case "/redirect":
      return Response.redirect("http://x/y", 302);
    case "/keep":
      return new Response("keep\\n", { headers: { connection: "keep-alive", "keep-alive": "timeout=5" } });
    case "/hop":
      return new Response("hop\\n", {
        headers: {
          connection: "close",
          "keep-alive": "timeout=7",
          te: "trailers",
          trailer: "x-t",
          upgrade: "websocket",
          "transfer-encoding": "chunked",
          "content-length": "99",
          date: "Mon, 01 Jan 2024 00:00:00 GMT",
          "x-a": "1",
          "content-type": "text/x",
        },
      });
    case "/head-cl":
      return new Response(null, { headers: { "content-length": "42" } });
    case "/head-te":
      return new Response(null, { headers: { "transfer-encoding": "chunked" } });
    case "/head-cl-body":
      return new Response("abcdef", { headers: { "content-length": "42" } });
    case "/cookies": {
      const h = new Headers();
      h.append("set-cookie", "a=1");
      h.append("x-b", "1");
      h.append("set-cookie", "b=2");
      return new Response("cookies\\n", { headers: h });
    }
    case "/cl-stream":
      return new Response(streamed("six!!\\n"), { headers: { "content-length": "6" } });
    case "/clone": {
      const a = new Response("cloned\\n");
      const b = a.clone();
      await a.text();
      return b;
    }
    case "/rewrap": {
      const a = new Response("rewrap\\n");
      return new Response(a.body, a);
    }
    case "/through":
      return fetch(url.searchParams.get("t"));
    case "/rewrap-fetch": {
      const a = await fetch(url.searchParams.get("t"));
      return new Response(a.body, a);
    }
    case "/head-body": {
      // A Durable Object's answer to HEAD has no body.
      const r = await env.OBJ.getByName("h").fetch(new Request("http://o/text", { method: "HEAD" }));
      return new Response(\`body null: \${r.body === null}\\n\`);
    }
    case "/object":
      return env.OBJ.getByName(url.searchParams.get("name") ?? "a").fetch(
        new Request("http://o" + url.searchParams.get("p"), req),
      );
    case "/object-as-sent":
      // A Durable Object's answer asked for as it is sent (statewalker/cellb.dev#608).
      return env.OBJ.getByName("a").fetch("http://o" + url.searchParams.get("p"), {
        encodeResponseBody: "manual",
      });
    case "/loader":
    case "/loader-read": {
      // A Worker Loader's code's answer, passed on or read as text (statewalker/cellb.dev#574).
      const r = await loaded(env)
        .getEntrypoint()
        .fetch("http://l" + url.searchParams.get("p"));
      return url.pathname === "/loader" ? r : new Response(await r.text());
    }
    case "/loader-rpc":
    case "/loader-rpc-bytes": {
      // An RPC method's answer: passed on, or how many bytes it reads as.
      const r = await loaded(env).getEntrypoint("Api").gzManual();
      return url.pathname === "/loader-rpc"
        ? r
        : new Response(String((await r.arrayBuffer()).byteLength));
    }
    case "/object-read": {
      // A Durable Object's answer read through its stub, as text.
      const r = await env.OBJ.getByName("a").fetch(new Request("http://o" + url.searchParams.get("p")));
      return new Response(await r.text());
    }
    case "/hold":
      // Answered once released, whatever the Worker's own connection headers say.
      entered++;
      await Promise.race([released, later(10_000)]);
      return new Response("held\\n", {
        headers: { connection: "keep-alive", "keep-alive": "timeout=5" },
      });
    case "/drip":
      // Its head and first bytes at once, the rest once released.
      return new Response(
        new ReadableStream({
          async start(c) {
            c.enqueue(new TextEncoder().encode("a\\n"));
            await Promise.race([released, later(10_000)]);
            c.enqueue(new TextEncoder().encode("b\\n"));
            c.close();
          },
        }),
      );
    case "/ws": {
      if (req.headers.get("upgrade") !== "websocket")
        return new Response("not a WebSocket\\n", { status: 426 });
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      server.addEventListener("message", (e) => {
        if (e.data === "release") {
          release();
          released = new Promise((r) => (release = r));
        }
        server.send(e.data === "entered?" ? \`entered \${entered}\` : \`echo \${e.data}\`);
      });
      server.addEventListener("close", (e) => server.close(e.code, e.reason));
      return new Response(null, { status: 101, webSocket: client });
    }
    // Bodies their Content-Encoding encodes (statewalker/cellb.dev#544).
    case "/gz":
    case "/br":
    case "/gz-upper":
    case "/gz-empty":
      return new Response(url.pathname === "/gz-empty" ? "" : "hello, encoded\\n", {
        headers: {
          "content-encoding": { "/gz": "gzip", "/br": "br", "/gz-upper": "GZIP", "/gz-empty": "gzip" }[
            url.pathname
          ],
          "content-type": "text/plain",
        },
      });
    case "/gz-null":
      return new Response(null, { headers: { "content-encoding": "gzip" } });
    case "/gz-stream":
      return new Response(streamed("hello, streamed\\n"), { headers: { "content-encoding": "gzip" } });
    case "/events": {
      // An event, an empty write, another event, 500 ms apart, in the coding and type asked
      // (statewalker/cellb.dev#573).
      const { readable, writable } = new TransformStream();
      const w = writable.getWriter();
      (async () => {
        await w.write(new TextEncoder().encode("data: one\\n\\n"));
        await later(500);
        await w.write(new Uint8Array(0));
        await later(500);
        await w.write(new TextEncoder().encode("data: two\\n\\n"));
        await later(500);
        await w.close();
      })();
      const headers = {
        "content-encoding": url.searchParams.get("enc"),
        "content-type": url.searchParams.get("type"),
      };
      return new Response(readable, { headers });
    }
    case "/gz-manual": {
      const gzipped = await new Response(
        new Blob(["hello, manual\\n"]).stream().pipeThrough(new CompressionStream("gzip")),
      ).arrayBuffer();
      return new Response(gzipped, { encodeBody: "manual", headers: { "content-encoding": "gzip" } });
    }
    case "/cache-gz": {
      // A gzip answer put in the cache, which stores it compressed, and matched
      // (statewalker/cellb.dev#607).
      const key = "http://cache.test/gz?" + url.searchParams.get("k");
      await caches.default.put(
        key,
        new Response("hello, cached\\n", {
          headers: { "content-encoding": "gzip", "cache-control": "max-age=3600" },
        }),
      );
      return (await caches.default.match(key)) ?? new Response("missed\\n", { status: 500 });
    }
    case "/ws-headers": {
      // A 101 with the subprotocol the Worker chose and headers of its own.
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      const headers = new Headers({ "x-a": "1", "Sec-WebSocket-Protocol": "two" });
      headers.append("set-cookie", "a=1");
      headers.append("set-cookie", "b=2");
      return new Response(null, { status: 101, webSocket: client, headers });
    }
    case "/ws-latin1": {
      // A 101 whose headers hold text beyond ASCII, which workerd sends as its UTF-8 bytes
      // (statewalker/cellb.dev#576).
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      server.addEventListener("message", (e) => server.send(\`echo \${e.data}\`));
      const headers = {
        "x-euro": "\\u20ac",
        "x-mixed": "\\u00e9\\u20ac",
        "x-name": "caf\\u00e9",
        "x-two": "\\u00ff\\u0080",
      };
      return new Response(null, { status: 101, webSocket: client, headers });
    }
    case "/ws-limit": {
      // A socket fed from the network, for messages too large for it (statewalker/cellb.dev#580):
      // its events, read by a request to /ws-limit-seen.
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      const seen = [];
      limits.set(url.searchParams.get("id"), seen);
      const size = (d) => (typeof d === "string" ? d.length : (d.byteLength ?? d.size));
      server.addEventListener("message", (e) => {
        seen.push(\`message \${size(e.data)}\`);
        server.send(\`got \${size(e.data)}\`);
      });
      server.addEventListener("error", (e) => {
        seen.push(\`error \${e.message} | \${e.error?.message} | \${server.readyState}\`);
        try {
          server.send("after");
          seen.push("sent after");
        } catch (err) {
          seen.push(\`send threw \${err}\`);
        }
      });
      server.addEventListener("close", (e) => seen.push(\`close \${e.code} \${e.reason} \${e.wasClean}\`));
      return new Response(null, { status: 101, webSocket: client });
    }
    case "/ws-limit-seen":
      return Response.json(limits.get(url.searchParams.get("id")) ?? null);
    case "/ws-403":
      return new Response("forbidden\\n", {
        status: 403,
        statusText: "Nope",
        headers: { "x-why": "test" },
      });
    case "/ws-426":
      return new Response("upgrade required\\n", {
        status: 426,
        headers: { upgrade: "websocket", connection: "upgrade" },
      });
    case "/echo-upgrade":
      return new Response(
        \`upgrade: \${req.headers.get("upgrade")}; connection: \${req.headers.get("connection")}\\n\`,
      );
    case "/throw":
      throw new Error("boom");
    case "/throw-later":
      await later(20);
      throw new Error("boom");
    case "/undefined":
      return undefined;
    case "/throw-pass":
      contexts.get(req).passThroughOnException();
      throw new Error("boom");
    case "/error-response":
      return Response.error();
  }
  return new Response("not found\\n", { status: 404 });
}

export class Obj extends DurableObject {
  fetch(req) {
    return route(new URL(req.url), req, this.env);
  }
}

export default {
  fetch(req, env, ctx) {
    contexts.set(req, ctx);
    return route(new URL(req.url), req, env);
  },
};
`;

const WRANGLER = {
  name: "wire",
  main: "index.js",
  compatibility_date: "2026-01-01",
  durable_objects: { bindings: [{ name: "OBJ", class_name: "Obj" }] },
  migrations: [{ tag: "v1", new_sqlite_classes: ["Obj"] }],
  worker_loaders: [{ binding: "LOADER" }],
};

/** The same Worker for `workerd serve`, which may reach the test's origin on 127.0.0.1. */
const capnp = (
  port: number,
  flags: string[] = [],
) => `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .mainWorker),
    (name = "net", network = (allow = ["public", "private", "local"])),
    (name = "cache", cache = (path = "cache")),
  ],
  sockets = [ ( name = "http", address = "127.0.0.1:${port}", http = (), service = "main" ) ],
);
const mainWorker :Workerd.Worker = (
  modules = [ (name = "index.js", esModule = embed "index.js") ],
  compatibilityDate = "2026-01-01",
  compatibilityFlags = [${flags.map((f) => JSON.stringify(f)).join(", ")}],
  globalOutbound = "net",
  cacheApiOutbound = "cache",
  bindings = [ (name = "OBJ", durableObjectNamespace = "Obj"), (name = "LOADER", workerLoader = ()) ],
  durableObjectNamespaces = [ (className = "Obj", uniqueKey = "obj-key", enableSql = true) ],
  durableObjectStorage = (inMemory = void),
);
`;

const temps: string[] = [];
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

/** The project, with compatibility flags of its own (`flags`). */
function project(flags: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "p535-"));
  temps.push(dir);
  writeFileSync(join(dir, "index.js"), WORKER);
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify(flags.length ? { ...WRANGLER, compatibility_flags: flags } : WRANGLER),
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

/** `workerd serve` on the project; with `flags`, experimental ones allowed (`--experimental`). */
async function startWorkerd(flags: string[] = []): Promise<{
  port: number;
  drain(): Promise<void>;
  close(): Promise<void>;
}> {
  const dir = project(flags);
  const port = await freePort();
  writeFileSync(join(dir, "config.capnp"), capnp(port, flags));
  // The Cache API's directory (workerd's `cache` service, experimental).
  mkdirSync(join(dir, "cache"));
  const proc: ChildProcess = spawn(bin, ["serve", "--experimental", "config.capnp"], {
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
  const stop = async (signal: NodeJS.Signals) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    const exited = new Promise((r) => proc.once("exit", r));
    proc.kill(signal);
    await exited;
  };
  return {
    port,
    /** workerd serve's drain: SIGTERM, then its exit once its connections are done. */
    drain: () => stop("SIGTERM"),
    close: () => stop("SIGKILL"),
  };
}

// An origin as Node answers: `Connection: keep-alive`, `Keep-Alive: timeout=5`, its length; its
// Date fixed, so that every server passes the same one on.
let origin: Server;
let outside = "";
beforeAll(async () => {
  origin = createServer((req, res) => {
    res.sendDate = false;
    res.setHeader("date", "Tue, 02 Jan 2024 00:00:00 GMT");
    if (req.url === "/gzip") {
      // An answer the origin sent gzipped, with its length (statewalker/cellb.dev#544).
      const gzipped = gzipSync("from outside, gzipped\n");
      res.writeHead(200, { "content-encoding": "gzip", "content-length": gzipped.length });
      return res.end(gzipped);
    }
    res.end("from outside\n");
  });
  await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
  outside = `http://127.0.0.1:${(origin.address() as AddressInfo).port}/`;
});
afterAll(() => new Promise<void>((r) => origin.close(() => r())));

interface Answer {
  /** The status line without its version. */
  status: string;
  version: string;
  /** `name: value`, the names lowercased, sorted. */
  headers: string[];
  body: string;
  framing: "length" | "chunked" | "none" | "close-delimited";
  complete: boolean;
}

interface Exchanged {
  answers: Answer[];
  /** How the connection was after the answers: ended by the server, or still serving. */
  connection: "ended" | "open" | "stuck";
}

type Sent = [method: string, path: string, headers?: string[], version?: string];

/** Parses the answers in `buf` to requests of `methods`, in order. */
function parse(buf: Buffer, methods: string[], ended: boolean): Answer[] {
  const answers: Answer[] = [];
  let at = 0;
  for (const method of methods) {
    const end = buf.indexOf("\r\n\r\n", at);
    if (end < 0) break;
    const [line, ...fields] = buf.subarray(at, end).toString("latin1").split("\r\n");
    const space = line.indexOf(" ");
    const status = line.slice(space + 1);
    const code = Number(status.slice(0, 3));
    const headers = fields
      .map((f) => {
        const colon = f.indexOf(":");
        return `${f.slice(0, colon).toLowerCase()}: ${f.slice(colon + 1).trim()}`;
      })
      .sort();
    const values = (name: string) =>
      headers.filter((h) => h.startsWith(`${name}: `)).map((h) => h.slice(name.length + 2));
    const answer = { status, version: line.slice(0, space), headers };
    let p = end + 4;
    if (method === "HEAD" || code === 204 || code === 304) {
      answers.push({ ...answer, body: "", framing: "none", complete: true });
      at = p;
      continue;
    }
    if (values("transfer-encoding").some((v) => /chunked/i.test(v))) {
      const parts: Buffer[] = [];
      let complete = false;
      for (;;) {
        const le = buf.indexOf("\r\n", p);
        if (le < 0) break;
        const size = Number.parseInt(buf.subarray(p, le).toString("latin1"), 16);
        if (size === 0) {
          complete = buf.subarray(le + 2, le + 4).toString("latin1") === "\r\n";
          if (complete) p = le + 4;
          break;
        }
        if (buf.length < le + 2 + size + 2) break;
        parts.push(buf.subarray(le + 2, le + 2 + size));
        p = le + 2 + size + 2;
      }
      const body = Buffer.concat(parts).toString("latin1");
      answers.push({ ...answer, body, framing: "chunked", complete });
      if (!complete) return answers;
      at = p;
      continue;
    }
    const length = values("content-length");
    if (length.length) {
      const n = Number(length[0]);
      const complete = buf.length >= p + n;
      const body = buf.subarray(p, p + n).toString("latin1");
      answers.push({ ...answer, body, framing: "length", complete });
      if (!complete) return answers;
      at = p + n;
      continue;
    }
    const body = buf.subarray(p).toString("latin1");
    answers.push({ ...answer, body, framing: "close-delimited", complete: ended });
    at = buf.length;
  }
  return answers;
}

const FOLLOW_UP = "GET /text HTTP/1.1\r\nHost: wire\r\n\r\n";

/**
 * Sends `requests` on one connection (pipelined), half-closing it after them if `halfClose`,
 * and reads the answers. A connection that should stay (the last request did not ask to close)
 * is shown to by a request it answers after them.
 */
function exchange(port: number, requests: Sent[], halfClose = false): Promise<Exchanged> {
  const methods = requests.map((r) => r[0]);
  const last = requests[requests.length - 1];
  const closes =
    halfClose ||
    (last[2] ?? []).some((h) => /^connection:\s*close$/i.test(h)) ||
    (last[3] === "HTTP/1.0" && !(last[2] ?? []).some((h) => /keep-alive/i.test(h)));
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let ended = false;
    let following = false;
    let done = false;
    const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: true }, () => {
      const text = requests
        .map(
          ([m, p, h = [], v = "HTTP/1.1"]) =>
            `${m} ${p} ${v}\r\nHost: wire\r\n${h.map((x) => `${x}\r\n`).join("")}\r\n`,
        )
        .join("");
      if (halfClose) socket.end(text);
      else socket.write(text);
    });
    const finish = (connection: Exchanged["connection"]) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const buf = Buffer.concat(chunks);
      resolve({
        answers: parse(buf, following ? [...methods, "GET"] : methods, ended).slice(
          0,
          methods.length,
        ),
        connection,
      });
      socket.destroy();
    };
    const timer = setTimeout(() => finish("stuck"), 5_000);
    const check = () => {
      const buf = Buffer.concat(chunks);
      if (following) {
        const answers = parse(buf, [...methods, "GET"], ended);
        if (answers.length > methods.length && answers[methods.length].complete) finish("open");
        else if (ended) finish("ended");
        return;
      }
      if (ended) return void setTimeout(() => finish("ended"), 20);
      const answers = parse(buf, methods, ended);
      if (answers.length < methods.length || !answers.every((a) => a.complete)) return;
      if (closes) return; // its end comes, or the timer tells it did not
      // A server that ends the connection does so right after the answer: then ask again.
      setTimeout(() => {
        if (done || ended) return;
        following = true;
        socket.write(FOLLOW_UP);
      }, 30);
    };
    socket.on("data", (b: Buffer) => {
      chunks.push(b);
      check();
    });
    socket.on("end", () => {
      ended = true;
      check();
    });
    socket.on("error", () => {
      ended = true;
      check();
    });
  });
}

const CLOSE = ["Connection: close"];
/** A WebSocket handshake's headers (RFC 6455's example key). */
const WEBSOCKET = [
  "Connection: Upgrade",
  "Upgrade: websocket",
  "Sec-WebSocket-Version: 13",
  "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
];
const text = "content-type: text/plain;charset=UTF-8";
const form = "content-type: application/x-www-form-urlencoded;charset=UTF-8";
const cookies = ["set-cookie: a=1", "set-cookie: b=2", "x-b: 1"];
/** The length of /big and /big-stream. */
const BIG = 1 << 19;

interface Case {
  name: string;
  requests: Sent[];
  halfClose?: boolean;
  /** What workerd answers. */
  answers: Partial<Answer>[];
  connection: Exchanged["connection"];
}

/** workerd's answer to GET (keep-alive and `Connection: close`) and HEAD on `path`. */
function answerKinds(
  path: string,
  get: Partial<Answer>,
  head: Partial<Answer> | "dropped",
  status = "200 OK",
): Case[] {
  const withClose = (a: Partial<Answer>) => ({
    ...a,
    headers: [...(a.headers ?? []), "connection: close"].sort(),
  });
  return [
    {
      name: `GET ${path}`,
      requests: [["GET", path]],
      answers: [{ status, ...get }],
      connection: "open",
    },
    {
      name: `GET ${path}, Connection: close`,
      requests: [["GET", path, CLOSE]],
      answers: [{ status, ...withClose(get) }],
      connection: "ended",
    },
    head === "dropped"
      ? { name: `HEAD ${path}`, requests: [["HEAD", path]], answers: [], connection: "ended" }
      : {
          name: `HEAD ${path}`,
          requests: [["HEAD", path]],
          answers: [{ status, body: "", framing: "none", ...head }],
          connection: "open",
        },
  ];
}

const length = (n: number, body: string, ...headers: string[]): Partial<Answer> => ({
  headers: [`content-length: ${n}`, ...headers].sort(),
  body,
  framing: "length",
  complete: true,
});
const chunked = (body: string, ...headers: string[]): Partial<Answer> => ({
  headers: ["transfer-encoding: chunked", ...headers].sort(),
  body,
  framing: "chunked",
  complete: true,
});
const headOnly = (...headers: string[]): Partial<Answer> => ({ headers: headers.sort() });
const noBody = (...headers: string[]): Partial<Answer> => ({
  headers: headers.sort(),
  body: "",
  framing: "none",
  complete: true,
});

function cases(): Case[] {
  // The origin is known once it listens: ORIGIN stands for it until then.
  const through = "/through?t=ORIGIN";
  const fromOutside = "date: Tue, 02 Jan 2024 00:00:00 GMT";
  // The bare 500 of an exception: it closes the connection, whatever the client asked.
  const internalError = (path: string): Case[] =>
    (
      [
        ["GET", [], "GET"],
        ["GET", CLOSE, "GET, Connection: close"],
        ["HEAD", [], "HEAD"],
      ] as const
    ).map(([m, h, name]) => ({
      name: `${name} ${path}`,
      requests: [[m, path, [...h]]],
      answers: [
        {
          status: "500 Internal Server Error",
          headers: ["connection: close", "content-length: 21"],
          ...(m === "HEAD"
            ? { body: "", framing: "none" as const }
            : { body: "Internal Server Error", framing: "length" as const }),
          complete: true,
        },
      ],
      connection: "ended",
    }));
  return [
    // Bodies of known length, and the empty ones.
    ...answerKinds("/text", length(6, "hello\n", text), headOnly("content-length: 6", text)),
    ...answerKinds("/bytes", length(3, "hi\n"), headOnly("content-length: 3")),
    ...answerKinds(
      "/json",
      length(7, '{"a":1}', "content-type: application/json"),
      headOnly("content-length: 7", "content-type: application/json"),
    ),
    ...answerKinds("/blob", length(5, "blob\n"), headOnly("content-length: 5")),
    // A Blob's stream knows its length, as workerd's (statewalker/cellb.dev#604).
    ...answerKinds("/blob-stream", length(8, "bstream\n"), headOnly("content-length: 8")),
    ...answerKinds("/form", length(7, "a=1&b=2", form), headOnly("content-length: 7", form)),
    ...answerKinds(
      "/s404",
      length(8, "missing\n", text),
      headOnly("content-length: 8", text),
      "404 Not Found",
    ),
    ...answerKinds(
      "/cookies",
      length(8, "cookies\n", text, ...cookies),
      headOnly("content-length: 8", text, ...cookies),
    ),
    ...answerKinds("/big", length(BIG, "a".repeat(BIG)), headOnly(`content-length: ${BIG}`)),
    ...answerKinds("/empty", length(0, "", text), headOnly(text)),
    ...answerKinds("/null", length(0, ""), headOnly()),
    ...answerKinds("/fixed", length(6, "fixed\n"), headOnly("content-length: 6")),
    ...answerKinds("/fixed0", length(0, ""), headOnly()),
    ...answerKinds("/clone", length(7, "cloned\n", text), headOnly("content-length: 7", text)),
    ...answerKinds("/rewrap", length(7, "rewrap\n", text), headOnly("content-length: 7", text)),
    ...answerKinds(
      "/redirect",
      length(0, "", "location: http://x/y"),
      headOnly("location: http://x/y"),
      "302 Found",
    ),
    ...answerKinds(
      through,
      length(13, "from outside\n", fromOutside),
      headOnly("content-length: 13", fromOutside),
    ),
    ...answerKinds(
      "/rewrap-fetch?t=ORIGIN",
      length(13, "from outside\n", fromOutside),
      headOnly("content-length: 13", fromOutside),
    ),
    // Durable Object answers (a HEAD request's answer has no body there).
    ...answerKinds("/object?p=/text", length(6, "hello\n", text), headOnly(text)),
    ...answerKinds("/object?p=/fixed", length(6, "fixed\n"), headOnly()),
    ...answerKinds(
      "/head-body",
      length(16, "body null: true\n", text),
      headOnly("content-length: 16", text),
    ),
    // Bodies of unknown length.
    ...answerKinds("/stream", chunked("streamed\n"), headOnly()),
    ...answerKinds("/stream-now", chunked("now\n"), headOnly()),
    ...answerKinds("/stream-empty", chunked(""), headOnly()),
    ...answerKinds("/big-stream", chunked("b".repeat(BIG)), headOnly()),
    ...answerKinds("/object?p=/stream", chunked("streamed\n"), headOnly()),
    // No body.
    ...answerKinds("/s204", noBody(), headOnly(), "204 No Content"),
    ...answerKinds("/s304", noBody(), headOnly(), "304 Not Modified"),
    ...answerKinds("/s205", length(0, ""), headOnly("content-length: 0"), "205 Reset Content"),
    // The Worker's own framing and connection headers: not sent; a HEAD answer keeps its length.
    ...answerKinds(
      "/hop",
      length(4, "hop\n", "content-type: text/x", "date: Mon, 01 Jan 2024 00:00:00 GMT", "x-a: 1"),
      "dropped",
    ),
    ...answerKinds("/keep", length(5, "keep\n", text), headOnly("content-length: 5", text)),
    ...answerKinds("/head-cl", length(0, ""), headOnly("content-length: 42")),
    ...answerKinds("/head-te", length(0, ""), headOnly()),
    ...answerKinds(
      "/head-cl-body",
      length(6, "abcdef", text),
      headOnly("content-length: 42", text),
    ),
    ...answerKinds("/cl-stream", chunked("six!!\n"), headOnly("content-length: 6")),
    // Exceptions.
    ...internalError("/throw"),
    ...internalError("/throw-later"),
    ...internalError("/undefined"),
    ...internalError("/error-response"),
    ...internalError("/object?p=/throw"),
    ...answerKinds("/throw-pass", length(0, ""), headOnly(), "500 Internal Server Error"),
    // A body that fails: the connection is dropped, before the head if it failed first.
    {
      name: "GET /stream-error",
      requests: [["GET", "/stream-error"]],
      answers: [{ status: "200 OK", ...chunked("part\n"), complete: false }],
      connection: "ended",
    },
    {
      name: "GET /stream-error-now",
      requests: [["GET", "/stream-error-now"]],
      answers: [],
      connection: "ended",
    },
    {
      name: "GET /fixed-short",
      requests: [["GET", "/fixed-short"]],
      answers: [{ status: "200 OK", ...length(10, "short\n"), complete: false }],
      connection: "ended",
    },
    {
      name: "GET /fixed-long",
      requests: [["GET", "/fixed-long"]],
      answers: [],
      connection: "ended",
    },
    // Half-closed after the request (statewalker/cellb.dev#535): a timer, an outbound fetch(), a
    // cold Durable Object, a streamed body.
    ...[
      ["/wait", length(7, "waited\n", text)],
      [through, length(13, "from outside\n", fromOutside)],
      ["/object?p=/text&name=cold-1", length(6, "hello\n", text)],
      ["/stream", chunked("streamed\n")],
      ["/text", length(6, "hello\n", text)],
    ].flatMap(([path, answer], i): Case[] => [
      {
        name: `GET ${path}, half-closed`,
        requests: [["GET", (path as string).replace("cold-1", `cold-${i}a`)]],
        halfClose: true,
        answers: [{ status: "200 OK", ...(answer as Partial<Answer>) }],
        connection: "ended",
      },
      {
        name: `GET ${path}, Connection: close, half-closed`,
        requests: [["GET", (path as string).replace("cold-1", `cold-${i}b`), CLOSE]],
        halfClose: true,
        answers: [
          {
            status: "200 OK",
            ...(answer as Partial<Answer>),
            headers: [...((answer as Partial<Answer>).headers ?? []), "connection: close"].sort(),
          },
        ],
        connection: "ended",
      },
    ]),
    // Pipelined requests, answered in order.
    {
      name: "pipelined /text /wait /stream",
      requests: [
        ["GET", "/text"],
        ["GET", "/wait"],
        ["GET", "/stream"],
      ],
      answers: [
        { status: "200 OK", ...length(6, "hello\n", text) },
        { status: "200 OK", ...length(7, "waited\n", text) },
        { status: "200 OK", ...chunked("streamed\n") },
      ],
      connection: "open",
    },
    {
      name: "pipelined /stream /text, the last one closing",
      requests: [
        ["GET", "/stream"],
        ["GET", "/text", CLOSE],
      ],
      answers: [
        { status: "200 OK", ...chunked("streamed\n") },
        { status: "200 OK", ...length(6, "hello\n", "connection: close", text) },
      ],
      connection: "ended",
    },
    {
      name: "pipelined /wait /text, half-closed",
      requests: [
        ["GET", "/wait"],
        ["GET", "/text"],
      ],
      halfClose: true,
      answers: [
        { status: "200 OK", ...length(7, "waited\n", text) },
        { status: "200 OK", ...length(6, "hello\n", text) },
      ],
      connection: "ended",
    },
    // A WebSocket upgrade the Worker refuses: its answer, as any other, on a connection that goes
    // on serving; an exception's bare 500; any other upgrade a plain request, its headers as sent
    // (statewalker/cellb.dev#546).
    {
      name: "WebSocket upgrade answered 403, with a body",
      requests: [["GET", "/ws-403", WEBSOCKET]],
      answers: [{ status: "403 Nope", ...length(10, "forbidden\n", text, "x-why: test") }],
      connection: "open",
    },
    {
      name: "WebSocket upgrade answered 426",
      requests: [["GET", "/ws-426", WEBSOCKET]],
      answers: [{ status: "426 Upgrade Required", ...length(17, "upgrade required\n", text) }],
      connection: "open",
    },
    {
      name: "WebSocket upgrade answered 200",
      requests: [["GET", "/text", WEBSOCKET]],
      answers: [{ status: "200 OK", ...length(6, "hello\n", text) }],
      connection: "open",
    },
    {
      name: "WebSocket upgrade answered 403, then a pipelined request",
      requests: [
        ["GET", "/ws-403", WEBSOCKET],
        ["GET", "/text"],
      ],
      answers: [
        { status: "403 Nope", ...length(10, "forbidden\n", text, "x-why: test") },
        { status: "200 OK", ...length(6, "hello\n", text) },
      ],
      connection: "open",
    },
    {
      name: "WebSocket upgrade, the Worker throws",
      requests: [["GET", "/throw", WEBSOCKET]],
      answers: [
        {
          status: "500 Internal Server Error",
          headers: ["connection: close", "content-length: 21"],
          body: "Internal Server Error",
          framing: "length",
          complete: true,
        },
      ],
      connection: "ended",
    },
    {
      name: "Upgrade: websocket without a handshake, as the Worker sees it",
      requests: [["GET", "/echo-upgrade", ["Connection: Upgrade", "Upgrade: websocket"]]],
      answers: [
        { status: "200 OK", ...length(40, "upgrade: websocket; connection: Upgrade\n", text) },
      ],
      connection: "open",
    },
    {
      name: "Upgrade: h2c is a plain request",
      requests: [
        [
          "GET",
          "/echo-upgrade",
          [
            "Connection: Upgrade, HTTP2-Settings",
            "Upgrade: h2c",
            "HTTP2-Settings: AAMAAABkAAQAAP__",
          ],
        ],
      ],
      answers: [
        {
          status: "200 OK",
          ...length(50, "upgrade: h2c; connection: Upgrade, HTTP2-Settings\n", text),
        },
      ],
      connection: "open",
    },
    {
      name: "Upgrade: h2c without Connection: Upgrade",
      requests: [["GET", "/echo-upgrade", ["Upgrade: h2c"]]],
      answers: [{ status: "200 OK", ...length(31, "upgrade: h2c; connection: null\n", text) }],
      connection: "open",
    },
    // HTTP/1.0: no chunks (the body ends with the connection), and a connection kept only when
    // asked.
    {
      name: "HTTP/1.0 GET /text",
      requests: [["GET", "/text", [], "HTTP/1.0"]],
      answers: [{ status: "200 OK", ...length(6, "hello\n", text) }],
      connection: "ended",
    },
    {
      name: "HTTP/1.0 GET /stream",
      requests: [["GET", "/stream", [], "HTTP/1.0"]],
      answers: [
        {
          status: "200 OK",
          headers: [],
          body: "streamed\n",
          framing: "close-delimited",
          complete: true,
        },
      ],
      connection: "ended",
    },
    {
      name: "HTTP/1.0 GET /text, Connection: keep-alive",
      requests: [["GET", "/text", ["Connection: keep-alive"], "HTTP/1.0"]],
      answers: [{ status: "200 OK", ...length(6, "hello\n", "connection: keep-alive", text) }],
      connection: "open",
    },
    {
      name: "HTTP/1.0 GET /stream, Connection: keep-alive",
      requests: [["GET", "/stream", ["Connection: keep-alive"], "HTTP/1.0"]],
      answers: [
        {
          status: "200 OK",
          headers: ["connection: keep-alive"],
          body: "streamed\n",
          framing: "close-delimited",
          complete: true,
        },
      ],
      connection: "ended",
    },
  ];
}

/** What the target answered, in the terms of the expectation (HTTP/1.0's version aside). */
async function check(port: number, c: Case) {
  const requests = c.requests.map(
    ([m, p, ...rest]) => [m, p.replace("ORIGIN", encodeURIComponent(outside)), ...rest] as Sent,
  );
  const got = await exchange(port, requests, c.halfClose);
  return {
    answers: got.answers.map((a, i) => {
      const want = c.answers[i] ?? {};
      return Object.fromEntries(Object.keys(want).map((k) => [k, a[k as keyof Answer]]));
    }),
    connection: got.connection,
  };
}

const expected = (c: Case) => ({ answers: c.answers, connection: c.connection });

describe("P535/P536 what a fleet node writes on the wire, as workerd serve", () => {
  const targets: [string, () => Promise<{ port: number; close(): Promise<unknown> }>][] = [
    ["workerd serve (the judge)", startWorkerd],
    ...(["workerd", "celld"] as const).map(
      (format) =>
        [
          `cellb serve, ${format} format`,
          async () => {
            const node: FleetNode = await startFleetNode({
              dir: project(),
              store: memoryObjectStore(),
              node: "a".repeat(32),
              listen: "127.0.0.1:0",
              clusterKey: "k".repeat(64),
              network: PRIVATE_NETWORK,
              format,
            });
            return { port: Number(new URL(node.url).port), close: () => node.close() };
          },
        ] as [string, () => Promise<{ port: number; close(): Promise<unknown> }>],
    ),
  ];
  for (const [name, start] of targets)
    describe(name, () => {
      let target: { port: number; close(): Promise<unknown> };
      beforeAll(async () => {
        target = await start();
      }, 60_000);
      afterAll(() => target?.close());
      it.each(cases().map((c) => [c.name, c] as const))("%s", async (_, c) => {
        expect(await check(target.port, c)).toEqual(expected(c));
      });
      it("cancels the body of an answer whose client went away", async () => {
        const canceled = async () =>
          (await exchange(target.port, [["GET", "/canceled", CLOSE]])).answers[0]?.body;
        const before = await canceled();
        await new Promise<void>((resolve) => {
          const socket = connect(target.port, "127.0.0.1", () =>
            socket.write("GET /endless HTTP/1.1\r\nHost: wire\r\n\r\n"),
          );
          let got = "";
          socket.on("data", (b: Buffer) => {
            got += b.toString("latin1");
            if (got.includes("tick")) {
              socket.destroy();
              resolve();
            }
          });
        });
        let after = before;
        for (let i = 0; i < 100 && after === before; i++) {
          await new Promise((r) => setTimeout(r, 20));
          after = await canceled();
        }
        expect([before, after]).toEqual(["canceled: 0\n", "canceled: 1\n"]);
      });
    });
});

describe("P536 a leaving node", () => {
  it("tells a client on a kept-alive connection to close, whatever the Worker says (celld format)", async () => {
    const node = await startFleetNode({
      dir: project(),
      store: memoryObjectStore(),
      node: "leaving",
      listen: "127.0.0.1:0",
      format: "celld",
    });
    const port = Number(new URL(node.url).port);
    const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
    const chunks: Buffer[] = [];
    let ended = false;
    socket.on("data", (b: Buffer) => chunks.push(b));
    socket.on("end", () => (ended = true));
    try {
      await new Promise<void>((r) => socket.once("connect", () => r()));
      socket.write("GET /text HTTP/1.1\r\nHost: wire\r\n\r\n");
      for (let i = 0; i < 100 && parse(Buffer.concat(chunks), ["GET"], false).length < 1; i++)
        await new Promise((r) => setTimeout(r, 20));
      expect(parse(Buffer.concat(chunks), ["GET"], false)[0]?.headers).toEqual([
        "content-length: 6",
        text,
      ]);
      chunks.length = 0;
      const leaving = node.close();
      socket.write("GET /keep HTTP/1.1\r\nHost: wire\r\n\r\n");
      for (let i = 0; i < 100 && !ended; i++) await new Promise((r) => setTimeout(r, 20));
      const [answer] = parse(Buffer.concat(chunks), ["GET"], ended);
      expect([answer?.headers, answer?.body, ended]).toEqual([
        ["connection: close", "content-length: 5", text],
        "keep\n",
        true,
      ]);
      await leaving;
    } finally {
      socket.destroy();
      await node.close();
    }
  }, 60_000);
});

/** Waits until the node's cache keeps what is put in it: the node joined its cluster. */
async function cacheServing(url: string): Promise<void> {
  const deadline = Date.now() + 40_000;
  for (;;) {
    const r = await fetch(new URL("/cache-gz?k=ready", url));
    await r.arrayBuffer();
    if (r.status === 200) return;
    if (Date.now() > deadline) throw new Error(`the cache of ${url} never served`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

describe("P544 a body goes encoded as its Content-Encoding says, as workerd serve's encodeBody", () => {
  // workerd's Response::send: `getContentEncoding` (exactly `gzip`, or `br` under
  // `brotli_content_encoding`, unless the Response was made with `encodeBody: "manual"`) encodes
  // the body on the way out, its length then unknown (`tryGetLength(encoding)`).
  const decoded = (a: Answer) => {
    const bytes = Buffer.from(a.body, "latin1");
    const encoding = a.headers.find((h) => h.startsWith("content-encoding: "))?.slice(18);
    if (!bytes.length || (encoding !== "gzip" && encoding !== "br")) return a.body;
    try {
      return (encoding === "gzip" ? gunzipSync(bytes) : brotliDecompressSync(bytes)).toString();
    } catch {
      return `undecodable ${encoding} (${bytes.length} bytes)`;
    }
  };
  const summary = (a: Answer) => ({
    status: a.status,
    framing: a.framing,
    headers: a.headers.filter((h) => !h.startsWith("date: ")),
    body: decoded(a),
  });
  const plain = "content-type: text/plain";
  const chunked = "transfer-encoding: chunked";
  const cases: [string, Sent, ReturnType<typeof summary>][] = [
    [
      "gzip, a Worker's text",
      ["GET", "/gz"],
      {
        status: "200 OK",
        framing: "chunked",
        headers: ["content-encoding: gzip", plain, chunked],
        body: "hello, encoded\n",
      },
    ],
    [
      "br, a Worker's text",
      ["GET", "/br"],
      {
        status: "200 OK",
        framing: "chunked",
        headers: ["content-encoding: br", plain, chunked],
        body: "hello, encoded\n",
      },
    ],
    [
      "GZIP (not exactly gzip) is sent as it is",
      ["GET", "/gz-upper"],
      {
        status: "200 OK",
        framing: "length",
        headers: ["content-encoding: GZIP", "content-length: 15", plain],
        body: "hello, encoded\n",
      },
    ],
    [
      "gzip, an empty body",
      ["GET", "/gz-empty"],
      {
        status: "200 OK",
        framing: "chunked",
        headers: ["content-encoding: gzip", plain, chunked],
        body: "",
      },
    ],
    [
      "gzip, no body",
      ["GET", "/gz-null"],
      {
        status: "200 OK",
        framing: "length",
        headers: ["content-encoding: gzip", "content-length: 0"],
        body: "",
      },
    ],
    [
      "gzip, a stream",
      ["GET", "/gz-stream"],
      {
        status: "200 OK",
        framing: "chunked",
        headers: ["content-encoding: gzip", chunked],
        body: "hello, streamed\n",
      },
    ],
    [
      "gzip, encodeBody manual",
      ["GET", "/gz-manual"],
      {
        status: "200 OK",
        framing: "length",
        headers: ["content-encoding: gzip", "content-length: 34"],
        body: "hello, manual\n",
      },
    ],
    // Through a Fetcher (statewalker/cellb.dev#574): the caller reads the answer decoded (workerd's
    // makeHttpResponse), and its server sends the bytes as they came, with their length (the
    // encodings match, so workerd's pump passes them through).
    [
      "gzip, encodeBody manual, through a Durable Object's stub",
      ["GET", "/object?p=/gz-manual"],
      {
        status: "200 OK",
        framing: "length",
        headers: ["content-encoding: gzip", "content-length: 34"],
        body: "hello, manual\n",
      },
    ],
    [
      "gzip, encodeBody manual, read through a Durable Object's stub",
      ["GET", "/object-read?p=/gz-manual"],
      {
        status: "200 OK",
        framing: "length",
        headers: ["content-length: 14", plain + ";charset=UTF-8"],
        body: "hello, manual\n",
      },
    ],
    // From a Worker Loader's code, whose isolate is another realm in CellB
    // (statewalker/cellb.dev#574): as through a Durable Object's stub.
    [
      "gzip, encodeBody manual, a Worker Loader's code",
      ["GET", "/loader?p=/gz-manual"],
      {
        status: "200 OK",
        framing: "length",
        headers: ["content-encoding: gzip", "content-length: 34"],
        body: "hello, loaded\n",
      },
    ],
    [
      "gzip, encodeBody manual, read from a Worker Loader's code",
      ["GET", "/loader-read?p=/gz-manual"],
      {
        status: "200 OK",
        framing: "length",
        headers: ["content-length: 14", plain + ";charset=UTF-8"],
        body: "hello, loaded\n",
      },
    ],
    [
      "gzip, a Worker Loader's code's text",
      ["GET", "/loader?p=/gz"],
      {
        status: "200 OK",
        framing: "chunked",
        headers: ["content-encoding: gzip", plain + ";charset=UTF-8", chunked],
        body: "hello, loaded\n",
      },
    ],
    [
      "gzip, encodeBody manual, an RPC method of a Worker Loader's code",
      ["GET", "/loader-rpc"],
      {
        status: "200 OK",
        framing: "length",
        headers: ["content-encoding: gzip", "content-length: 34"],
        body: "hello, loaded\n",
      },
    ],
    [
      "encodeBody manual, an RPC method's answer reads as its bytes",
      ["GET", "/loader-rpc-bytes"],
      {
        status: "200 OK",
        framing: "length",
        headers: ["content-length: 2", plain + ";charset=UTF-8"],
        body: "34",
      },
    ],
    [
      "a Worker Loader's code's own headers named as CellB's isolate port's",
      ["GET", "/loader?p=/own-headers"],
      {
        status: "200 OK",
        framing: "chunked",
        headers: [
          "content-encoding: gzip",
          plain + ";charset=UTF-8",
          chunked,
          "x-cellb-body-x: y",
          "x-cellb-body: length=1;coded",
        ],
        body: "hello, loaded\n",
      },
    ],
    [
      "a Worker Loader's code's plain text keeps its length",
      ["GET", "/loader?p=/text"],
      {
        status: "200 OK",
        framing: "length",
        headers: ["content-length: 14", plain + ";charset=UTF-8"],
        body: "hello, loaded\n",
      },
    ],
    // Asked for as it is sent (`encodeResponseBody: "manual"`, statewalker/cellb.dev#608): the
    // caller's answer is the bytes as the far side sent them, which its server sends as they are.
    [
      "gzip, asked for as it is sent through a Durable Object's stub",
      ["GET", "/object-as-sent?p=/gz"],
      {
        status: "200 OK",
        framing: "chunked",
        headers: ["content-encoding: gzip", plain, chunked],
        body: "hello, encoded\n",
      },
    ],
    [
      "gzip, encodeBody manual, asked for as it is sent through a Durable Object's stub",
      ["GET", "/object-as-sent?p=/gz-manual"],
      {
        status: "200 OK",
        framing: "length",
        headers: ["content-encoding: gzip", "content-length: 34"],
        body: "hello, manual\n",
      },
    ],
    // The cache stores a gzip answer compressed; its match reads decoded, and the server sends the
    // stored bytes as they are, with their length (statewalker/cellb.dev#607).
    [
      "gzip, a cache's match",
      ["GET", "/cache-gz?k=1"],
      {
        status: "200 OK",
        framing: "length",
        headers: [
          "cache-control: max-age=3600",
          "cf-cache-status: HIT",
          "content-encoding: gzip",
          "content-length: 34",
          plain + ";charset=UTF-8",
        ],
        body: "hello, cached\n",
      },
    ],
    [
      "gzip, HEAD",
      ["HEAD", "/gz"],
      { status: "200 OK", framing: "none", headers: ["content-encoding: gzip", plain], body: "" },
    ],
  ];
  // A fetched answer the origin sent gzipped: workerd sends its bytes as they came, with their
  // length. Node's fetch() always decodes, and gives no way to the bytes it received: CellB
  // encodes the decoded body again, its length unknown (chunked).
  const fetched = (judge: boolean): ReturnType<typeof summary> => ({
    status: "200 OK",
    framing: judge ? "length" : "chunked",
    headers: ["content-encoding: gzip", judge ? "content-length: 42" : chunked],
    body: "from outside, gzipped\n",
  });
  const targets: [string, boolean, () => Promise<{ port: number; close(): Promise<unknown> }>][] = [
    ["workerd serve (the judge)", true, startWorkerd],
    ...(["workerd", "celld"] as const).map(
      (format) =>
        [
          `cellb serve, ${format} format`,
          false,
          async () => {
            const node = await startFleetNode({
              dir: project(),
              store: memoryObjectStore(),
              node: "a".repeat(32),
              listen: "127.0.0.1:0",
              clusterKey: "k".repeat(64),
              format,
              network: PRIVATE_NETWORK,
              // A cluster's cache serves once the node joined (`joinMs`, a quarter longer than the
              // lease), as workerd's cluster cache does (statewalker/cellb.dev#564).
              leaseTtlMs: 5_000,
            });
            await cacheServing(node.url);
            return { port: Number(new URL(node.url).port), close: () => node.close() };
          },
        ] as [string, boolean, () => Promise<{ port: number; close(): Promise<unknown> }>],
    ),
  ];
  describe.each(targets)("%s", (_, judge, start) => {
    let target: Awaited<ReturnType<typeof start>>;
    beforeAll(async () => {
      target = await start();
    }, 60_000);
    afterAll(() => target?.close());
    it.each(cases)("%s", async (_name, sent, want) => {
      const got = await exchange(target.port, [sent]);
      expect(got.answers.map(summary)).toEqual([want]);
    });
    it("gzip, a fetched answer the origin sent gzipped", async () => {
      const got = await exchange(target.port, [
        ["GET", `/through?t=${encodeURIComponent(`${outside}gzip`)}`],
      ]);
      expect(got.answers.map(summary)).toEqual([fetched(judge)]);
    });
  });
});

describe("P546 a Worker's 101, as workerd serve writes it", () => {
  // kj-hyper's acceptWebSocket: the handshake's own headers, the subprotocol the Worker chose (of
  // those the client offered), and the Worker's other headers.
  const targets: [string, () => Promise<{ port: number; close(): Promise<unknown> }>][] = [
    ["workerd serve (the judge)", startWorkerd],
    ...(["workerd", "celld"] as const).map(
      (format) =>
        [
          `cellb serve, ${format} format`,
          async () => {
            const node = await startFleetNode({
              dir: project(),
              store: memoryObjectStore(),
              node: "a".repeat(32),
              listen: "127.0.0.1:0",
              clusterKey: "k".repeat(64),
              format,
            });
            return { port: Number(new URL(node.url).port), close: () => node.close() };
          },
        ] as [string, () => Promise<{ port: number; close(): Promise<unknown> }>],
    ),
  ];
  it.each(targets)(
    "%s",
    async (_, start) => {
      const target = await start();
      try {
        // The subprotocols a browser offers, the Worker choosing one of them or none.
        const handshake = (path: string) =>
          new Promise<[string, string[]]>((resolve) => {
            const socket = connect(target.port, "127.0.0.1", () =>
              socket.write(
                `GET ${path} HTTP/1.1\r\nHost: wire\r\n${[...WEBSOCKET, "Sec-WebSocket-Protocol: one, two"].map((h) => `${h}\r\n`).join("")}\r\n`,
              ),
            );
            let got = "";
            socket.on("data", (b: Buffer) => {
              got += b.toString("latin1");
              const end = got.indexOf("\r\n\r\n");
              if (end < 0) return;
              socket.destroy();
              const [line, ...fields] = got.slice(0, end).split("\r\n");
              const headers = fields.map((f) => {
                const colon = f.indexOf(":");
                return `${f.slice(0, colon).toLowerCase()}: ${f.slice(colon + 1).trim()}`;
              });
              resolve([line, headers.sort()]);
            });
          });
        const accept = "sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=";
        expect([await handshake("/ws-headers"), await handshake("/ws")]).toEqual([
          [
            "HTTP/1.1 101 Switching Protocols",
            [
              "connection: Upgrade",
              accept,
              "sec-websocket-protocol: two",
              "set-cookie: a=1",
              "set-cookie: b=2",
              "upgrade: websocket",
              "x-a: 1",
            ],
          ],
          [
            "HTTP/1.1 101 Switching Protocols",
            ["connection: Upgrade", accept, "upgrade: websocket"],
          ],
        ]);
      } finally {
        await target.close();
      }
    },
    60_000,
  );
  // A header value beyond ASCII goes as the UTF-8 bytes of its text, once, as in any other answer
  // (it went encoded twice), after the handshake's own headers in kj-hyper's order
  // (statewalker/cellb.dev#576).
  it.each(targets)(
    "%s: the head of a 101 whose headers go beyond ASCII",
    async (_, start) => {
      const target = await start();
      try {
        // The head, then the echo of a text message beyond ASCII: the frames after the head go
        // as before.
        const [head, echo] = await new Promise<[string, string]>((resolve) => {
          const socket = connect(target.port, "127.0.0.1", () =>
            socket.write(
              `GET /ws-latin1 HTTP/1.1\r\nHost: wire\r\n${WEBSOCKET.map((h) => `${h}\r\n`).join("")}\r\n`,
            ),
          );
          let got = Buffer.alloc(0);
          let sent = false;
          socket.on("data", (b: Buffer) => {
            got = Buffer.concat([got, b]);
            const end = got.indexOf("\r\n\r\n");
            if (end < 0) return;
            if (!sent) {
              sent = true;
              const text = Buffer.from("caf\u00e9 \u20ac", "utf8");
              const mask = Buffer.from([1, 2, 3, 4]);
              const masked = text.map((x, i) => x ^ mask[i % 4]);
              socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | text.length]), mask, masked]));
            }
            const frame = got.subarray(end + 4);
            if (frame.length < 2 || frame.length < 2 + frame[1]) return;
            socket.destroy();
            resolve([
              got.subarray(0, end + 4).toString("latin1"),
              frame.subarray(0, 2 + frame[1]).toString("latin1"),
            ]);
          });
        });
        const utf8 = (text: string) => Buffer.from(text, "utf8").toString("latin1");
        expect(echo).toBe(`\u0081\u000e${utf8("echo caf\u00e9 \u20ac")}`);
        expect(head).toBe(
          utf8(
            [
              "HTTP/1.1 101 Switching Protocols",
              "Connection: Upgrade",
              "Upgrade: websocket",
              "Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
              "x-euro: \u20ac",
              "x-mixed: \u00e9\u20ac",
              "x-name: caf\u00e9",
              "x-two: \u00ff\u0080",
              "",
              "",
            ].join("\r\n"),
          ),
        );
      } finally {
        await target.close();
      }
    },
    60_000,
  );
});

describe("P573 an encoded event stream is flushed after each write, as workerd serve's", () => {
  // workerd's Response::send: a body it encodes whose Content-Type is `text/event-stream`
  // (`MimeType::extract`: the last valid type of the list, any case, any parameters) goes through
  // its compressor with a flush after each write (`FlushCompressionAfterWrite`: Z_SYNC_FLUSH,
  // BROTLI_OPERATION_FLUSH), each output of kj's compressor a chunk of its own; any other is
  // flushed only at its end (statewalker/cellb.dev#573).
  const targets: [string, () => Promise<{ port: number; close(): Promise<unknown> }>][] = [
    ["workerd serve (the judge)", startWorkerd],
    ...(["workerd", "celld"] as const).map(
      (format) =>
        [
          `cellb serve, ${format} format`,
          async () => {
            const node = await startFleetNode({
              dir: project(),
              store: memoryObjectStore(),
              node: "a".repeat(32),
              listen: "127.0.0.1:0",
              clusterKey: "k".repeat(64),
              format,
            });
            return { port: Number(new URL(node.url).port), close: () => node.close() };
          },
        ] as [string, () => Promise<{ port: number; close(): Promise<unknown> }>],
    ),
  ];
  /**
   * The chunks of one answer (in hex, the terminator as ""), by the 500 ms step of the Worker's
   * writes they came in, counted from the head.
   */
  const steps = (port: number, enc: string, type: string) =>
    new Promise<string[][]>((resolve, reject) => {
      const path = `/events?enc=${enc}&type=${encodeURIComponent(type)}`;
      const socket = connect(port, "127.0.0.1", () =>
        socket.write(`GET ${path} HTTP/1.1\r\nHost: wire\r\n\r\n`),
      );
      const seen: string[][] = [[], [], [], []];
      let buf = Buffer.alloc(0);
      let headAt: number | undefined;
      socket.on("error", reject);
      socket.on("data", (b: Buffer) => {
        buf = Buffer.concat([buf, b]);
        if (headAt === undefined) {
          const end = buf.indexOf("\r\n\r\n");
          if (end < 0) return;
          headAt = Date.now();
          buf = buf.subarray(end + 4);
        }
        for (;;) {
          const crlf = buf.indexOf("\r\n");
          if (crlf < 0) return;
          const size = Number.parseInt(buf.subarray(0, crlf).toString(), 16);
          if (buf.length < crlf + 4 + size) return;
          const step = Math.min(3, Math.floor((Date.now() - headAt + 250) / 500));
          seen[step].push(buf.subarray(crlf + 2, crlf + 2 + size).toString("hex"));
          buf = buf.subarray(crlf + 4 + size);
          if (size === 0) {
            socket.destroy();
            return resolve(seen);
          }
        }
      });
    });
  /** The steps of the seven kinds of answer from the server `start` starts, checked. */
  const flushed = async (start: () => Promise<{ port: number; close(): Promise<unknown> }>) => {
    const target = await start();
    try {
      const kinds: [string, string][] = [
        ["gzip", "text/event-stream"],
        ["br", "text/event-stream"],
        ["gzip", "Text/Event-Stream; charset=utf-8"],
        ["gzip", "text/plain, text/event-stream"],
        ["gzip", "text/event-stream, */*"],
        ["gzip", "text/event-stream, text/plain"],
        ["br", "text/plain"],
      ];
      const seen = await Promise.all(kinds.map(([enc, type]) => steps(target.port, enc, type)));
      const gzipFlushed = [
        ["1f8b0800000000000003", "4a492c49b452c8cf4be5e202000000ffff"],
        ["000000ffff"],
        ["4a01334bcaf3b9b800000000ffff"],
        ["0300a20d4a3f16000000", ""],
      ];
      expect(
        Object.fromEntries(kinds.map(([enc, type], i) => [`${enc} ${type}`, seen[i]])),
      ).toEqual({
        "gzip text/event-stream": gzipFlushed,
        "br text/event-stream": [
          ["050580646174613a206f6e650a0a"],
          [],
          ["500000405ae18dee4e11a24a04b66000"],
          ["03", ""],
        ],
        "gzip Text/Event-Stream; charset=utf-8": gzipFlushed,
        "gzip text/plain, text/event-stream": gzipFlushed,
        "gzip text/event-stream, */*": gzipFlushed,
        "gzip text/event-stream, text/plain": [
          ["1f8b0800000000000003"],
          [],
          [],
          ["4b492c49b452c8cf4be5e24a01334bcaf3b9b800a20d4a3f16000000", ""],
        ],
        "br text/plain": [[], [], [], ["850a80646174613a206f6e650a0a646174613a2074776f0a0a03", ""]],
      });
    } finally {
      await target.close();
    }
  };
  it.each(targets)("%s", (_, start) => flushed(start), 60_000);
  // The chunks follow kj's writes, not the moment Node's zlib hands its output over: with its
  // `data` events late (as they came on a loaded CI machine), each step's bytes still go as their
  // own writes (statewalker/cellb.dev#573).
  it.each(targets.slice(1))(
    "%s, its compressor's events late",
    async (_, start) => {
      const proto = Object.getPrototypeOf(
        Object.getPrototypeOf(Object.getPrototypeOf(createGzip())),
      );
      const own = Object.getOwnPropertyDescriptor(proto, "emit");
      const emit = proto.emit;
      // Every event of a compressor comes 20 ms late, in its order (a `data` after its `end`
      // would be lost by a reader).
      const queues = new WeakMap<object, Promise<void>>();
      proto.emit = function (this: object, event: string, ...args: unknown[]) {
        const before = queues.get(this) ?? Promise.resolve();
        const late = () =>
          new Promise<void>((resolve) =>
            setTimeout(() => {
              try {
                emit.call(this, event, ...args);
              } finally {
                resolve();
              }
            }, 20),
          );
        queues.set(this, before.then(late));
        return true;
      };
      try {
        await flushed(start);
      } finally {
        if (own) Object.defineProperty(proto, "emit", own);
        else delete proto.emit;
      }
    },
    60_000,
  );
});

describe("P580 a message from the network too large for its socket, as workerd serve", () => {
  // workerd's read loop takes at most 32 MiB in a message a socket fed from the network
  // receives (`WEBSOCKET_MAX_MESSAGE_SIZE`; 128 MiB with `increase_websocket_message_size`), its
  // earlier fragments counted: kj-http refuses the frame whose header goes past that with close
  // 1009 `Message is too large: <frame> > <room left>` and ends the connection, and the Worker's
  // end gets an `error` event, CLOSED, never a `close` event; what it sends then is dropped.
  const MiB = 1 << 20;
  const LARGE = ["increase_websocket_message_size"];
  const fleet =
    (format: "workerd" | "celld", flags: string[]) =>
    async (): Promise<{ port: number; close(): Promise<unknown> }> => {
      const node = await startFleetNode({
        dir: project(flags),
        store: memoryObjectStore(),
        node: "a".repeat(32),
        listen: "127.0.0.1:0",
        clusterKey: "k".repeat(64),
        format,
      });
      return { port: Number(new URL(node.url).port), close: () => node.close() };
    };
  const targets = (
    flags: string[],
  ): [string, boolean, () => Promise<{ port: number; close(): Promise<unknown> }>][] => [
    ["workerd serve (the judge)", true, () => startWorkerd(flags)],
    ["cellb serve, workerd format", false, fleet("workerd", flags)],
    ["cellb serve, celld format", false, fleet("celld", flags)],
  ];

  /** A client's frame (masked, its key zero) announcing `length` bytes, with `payload`. */
  const frame = (fin: boolean, opcode: number, length: number, payload = Buffer.alloc(0)) => {
    const first = (fin ? 0x80 : 0) | opcode;
    let head: Buffer;
    if (length < 126) head = Buffer.from([first, 0x80 | length]);
    else if (length < 65536) {
      head = Buffer.from([first, 0x80 | 126, 0, 0]);
      head.writeUInt16BE(length, 2);
    } else {
      head = Buffer.alloc(10);
      head[0] = first;
      head[1] = 0x80 | 127;
      head.writeBigUInt64BE(BigInt(length), 2);
    }
    return Buffer.concat([head, Buffer.alloc(4), payload]);
  };

  /** The client connections to close once their test is done (a close the Worker sees). */
  const open = new Set<Socket>();
  afterEach(() => {
    for (const s of open) s.destroy();
    open.clear();
  });

  /**
   * Opens a WebSocket to /ws-limit, sends `frames` once the 101 came, and reads the server's
   * frames (`close <code> <reason>`, `text <text>`) until it ends the connection, or `done`
   * holds of them (the connection then stays open until the test is done).
   */
  const talk = (port: number, id: string, frames: Buffer[], done: (got: string[]) => boolean) =>
    new Promise<{ frames: string[]; ended: boolean }>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () =>
        socket.write(
          `GET /ws-limit?id=${id} HTTP/1.1\r\nHost: wire\r\n${WEBSOCKET.map((h) => `${h}\r\n`).join("")}\r\n`,
        ),
      );
      open.add(socket);
      const got: string[] = [];
      let buf = Buffer.alloc(0);
      let upgraded = false;
      const finish = (ended: boolean) => {
        clearTimeout(timer);
        if (ended) socket.destroy();
        resolve({ frames: [...got], ended });
      };
      const timer = setTimeout(() => finish(false), 20_000);
      // A connection the server resets while the test still writes ends it too.
      socket.on("error", () => finish(true));
      socket.on("end", () => finish(true));
      socket.on("data", (b: Buffer) => {
        buf = Buffer.concat([buf, b]);
        if (!upgraded) {
          const end = buf.indexOf("\r\n\r\n");
          if (end < 0) return;
          const line = buf.subarray(0, buf.indexOf("\r\n")).toString("latin1");
          if (line !== "HTTP/1.1 101 Switching Protocols") return reject(new Error(line));
          upgraded = true;
          buf = buf.subarray(end + 4);
          for (const f of frames) socket.write(f);
        }
        while (buf.length >= 2) {
          let length = buf[1] & 0x7f;
          let at = 2;
          if (length === 126) [length, at] = [buf.readUInt16BE(2), 4];
          else if (length === 127) [length, at] = [Number(buf.readBigUInt64BE(2)), 10];
          if (buf.length < at + length) return;
          const payload = buf.subarray(at, at + length);
          const op = buf[0] & 0x0f;
          got.push(
            op === 8
              ? `close ${payload.readUInt16BE(0)} ${payload.subarray(2).toString()}`
              : `${op === 1 ? "text" : `op ${op}`} ${payload.toString()}`,
          );
          buf = buf.subarray(at + length);
        }
        if (done(got)) finish(false);
      });
    });

  /** What the Worker's end saw: read once it saw something, and again a while later. */
  const seen = async (port: number, id: string, until: (s: string[]) => boolean) => {
    const read = async () =>
      ((await (await fetch(`http://127.0.0.1:${port}/ws-limit-seen?id=${id}`)).json()) ??
        []) as string[];
    for (let i = 0; i < 100 && !until(await read()); i++)
      await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 500));
    return read();
  };

  const error = (description: string, code = 1009) => {
    const message = `WebSocket protocol error; protocolError.statusCode = ${code}; protocolError.description = ${description}`;
    return `error Uncaught Error: ${message} | ${message} | 3`;
  };
  const failed = (s: string[]) => s.some((e) => e.startsWith("error") || e.startsWith("close"));
  const zeros = (n: number) => Buffer.alloc(n);

  it.each(targets([]))(
    "%s: past 32 MiB, in one frame or in fragments; 32 MiB is taken",
    async (name, _, start) => {
      const target = await start();
      try {
        const id = (kind: string) => `${kind}-${name.replace(/\W+/g, "-")}`;
        // A frame announcing 32 MiB and one byte: refused at its header.
        const one = await talk(target.port, id("one"), [frame(true, 2, 32 * MiB + 1)], () => false);
        expect(one).toEqual({
          frames: ["close 1009 Message is too large: 33554433 > 33554432"],
          ended: true,
        });
        expect(await seen(target.port, id("one"), failed)).toEqual([
          error("Message is too large: 33554433 > 33554432"),
          "sent after",
        ]);
        // Two fragments of 12 MiB leave 8 MiB: a third of 12 MiB is refused.
        const fragments = await talk(
          target.port,
          id("fragments"),
          [
            frame(false, 2, 12 * MiB, zeros(12 * MiB)),
            frame(false, 0, 12 * MiB, zeros(12 * MiB)),
            frame(true, 0, 12 * MiB),
          ],
          () => false,
        );
        expect(fragments).toEqual({
          frames: ["close 1009 Message is too large: 12582912 > 8388608"],
          ended: true,
        });
        expect(await seen(target.port, id("fragments"), failed)).toEqual([
          error("Message is too large: 12582912 > 8388608"),
          "sent after",
        ]);
        // 32 MiB exactly, as text: delivered.
        const exact = await talk(
          target.port,
          id("exact"),
          [frame(true, 1, 32 * MiB, Buffer.alloc(32 * MiB, "a"))],
          (got) => got.length > 0,
        );
        expect(exact).toEqual({ frames: ["text got 33554432"], ended: false });
        expect(await seen(target.port, id("exact"), (s) => s.length > 0)).toEqual([
          "message 33554432",
        ]);
      } finally {
        await target.close();
      }
    },
    120_000,
  );

  it.each(targets(LARGE))(
    "%s: with increase_websocket_message_size, past 128 MiB; 32 MiB and one byte is taken",
    async (name, _, start) => {
      const target = await start();
      try {
        const id = (kind: string) => `${kind}-large-${name.replace(/\W+/g, "-")}`;
        const one = await talk(
          target.port,
          id("one"),
          [frame(true, 2, 128 * MiB + 1)],
          () => false,
        );
        expect(one).toEqual({
          frames: ["close 1009 Message is too large: 134217729 > 134217728"],
          ended: true,
        });
        expect(await seen(target.port, id("one"), failed)).toEqual([
          error("Message is too large: 134217729 > 134217728"),
          "sent after",
        ]);
        const taken = await talk(
          target.port,
          id("taken"),
          [frame(true, 2, 32 * MiB + 1, zeros(32 * MiB + 1))],
          (got) => got.length > 0,
        );
        expect(taken).toEqual({ frames: ["text got 33554433"], ended: false });
        expect(await seen(target.port, id("taken"), (s) => s.length > 0)).toEqual([
          "message 33554433",
        ]);
      } finally {
        await target.close();
      }
    },
    120_000,
  );

  // The frames kj-http refuses by their header, whatever their size, fail the Worker's end as
  // well, with kj-http's close reason; the messages before such a frame reach the Worker first,
  // and the node goes on serving (one such frame took the whole node down). kj-http takes text
  // that is not UTF-8 (the Worker gets it with U+FFFD) and an unmasked client frame, which `ws`
  // refuses, with its own description and no close reason (docs/gaps.md).
  it.each(targets([]))(
    "%s: a frame refused for another reason, and text that is not UTF-8",
    async (name, judge, start) => {
      const target = await start();
      try {
        const id = (kind: string) => `${kind}-${name.replace(/\W+/g, "-")}`;
        const utf8 = await talk(
          target.port,
          id("utf8"),
          [frame(true, 1, 2, Buffer.from([0xc3, 0x28]))],
          (got) => got.length > 0,
        );
        expect(utf8).toEqual({ frames: ["text got 2"], ended: false });
        expect(await seen(target.port, id("utf8"), (s) => s.length > 0)).toEqual(["message 2"]);
        const hi = Buffer.from("hi");
        const refusedByHeader: [string, Buffer[], number, string][] = [
          [
            "rsv2",
            [Buffer.from([0xa2, 0x80, 0, 0, 0, 0])],
            1002,
            "Received frame had RSV bits 2 or 3 set",
          ],
          [
            "rsv1-ping",
            [Buffer.from([0xc9, 0x80, 0, 0, 0, 0])],
            1002,
            "Received frame had RSV1 set on a control or continuation frame",
          ],
          [
            "long-ping",
            [frame(true, 9, 126, zeros(126))],
            1002,
            "Received control frame with payload larger than 125 bytes",
          ],
          ["continuation", [frame(true, 0, 2, hi)], 1002, "Unexpected continuation frame"],
          [
            "missing",
            [frame(false, 1, 2, hi), frame(true, 1, 2, hi)],
            1002,
            "Missing continuation frame",
          ],
          ["fragmented-ping", [frame(false, 9, 0)], 1002, "Received fragmented control frame"],
          // A control frame is counted against the room its message has left.
          [
            "ping-past-room",
            [frame(false, 2, 32 * MiB - 10, zeros(32 * MiB - 10)), frame(true, 9, 20, zeros(20))],
            1009,
            "Message is too large: 20 > 10",
          ],
        ];
        for (const [kind, frames, code, description] of refusedByHeader) {
          const refused = await talk(target.port, id(kind), frames, () => false);
          expect(refused, kind).toEqual({ frames: [`close ${code} ${description}`], ended: true });
          expect(await seen(target.port, id(kind), failed), kind).toEqual([
            error(description, code),
            "sent after",
          ]);
        }
        // A message, then a refused frame, in one write: the message reaches the Worker first.
        const after = await talk(
          target.port,
          id("after"),
          [Buffer.concat([frame(true, 1, 2, hi), Buffer.from([0xa2, 0x80, 0, 0, 0, 0])])],
          () => false,
        );
        expect(after.ended).toBe(true);
        expect(after.frames.filter((f) => f.startsWith("close"))).toEqual([
          "close 1002 Received frame had RSV bits 2 or 3 set",
        ]);
        expect(await seen(target.port, id("after"), failed)).toEqual([
          "message 2",
          error("Received frame had RSV bits 2 or 3 set", 1002),
          "sent after",
        ]);
        const unmasked = await talk(
          target.port,
          id("unmasked"),
          [Buffer.from([0x81, 0x02, 0x68, 0x69])],
          (got) => got.some((f) => f.startsWith("text")),
        );
        expect(unmasked).toEqual(
          judge
            ? { frames: ["text got 2"], ended: false }
            : { frames: ["close 1002 "], ended: true },
        );
        expect(await seen(target.port, id("unmasked"), (s) => s.length > 0)).toEqual(
          judge ? ["message 2"] : [error("MASK must be set", 1002), "sent after"],
        );
        // Still serving.
        expect(await (await fetch(`http://127.0.0.1:${target.port}/text`)).text()).toBe("hello\n");
      } finally {
        await target.close();
      }
    },
    120_000,
  );
});

describe("P575 a connection waits 15 s for a request's head, as workerd serve's", () => {
  // kj-hyper's `header_read_timeout`: from the moment a connection waits for a head (its start,
  // or the end of the answer before) the head has 15 s to come whole, the bytes of an unfinished
  // one not counting; then the connection closes, saying nothing (statewalker/cellb.dev#575).
  const targets: [string, () => Promise<{ port: number; close(): Promise<unknown> }>][] = [
    ["workerd serve (the judge)", startWorkerd],
    ...(["workerd", "celld"] as const).map(
      (format) =>
        [
          `cellb serve, ${format} format`,
          async () => {
            const node = await startFleetNode({
              dir: project(),
              store: memoryObjectStore(),
              node: "a".repeat(32),
              listen: "127.0.0.1:0",
              clusterKey: "k".repeat(64),
              format,
            });
            return { port: Number(new URL(node.url).port), close: () => node.close() };
          },
        ] as [string, () => Promise<{ port: number; close(): Promise<unknown> }>],
    ),
  ];
  const GET = "GET /text HTTP/1.1\r\nHost: wire\r\n\r\n";
  /** One connection: what it writes when (ms after connecting), what came back, when it closed. */
  const watch = (port: number, writes: [number, string][], forMs: number) =>
    new Promise<{ chunks: [number, string][]; closed?: number }>((resolve) => {
      const chunks: [number, string][] = [];
      const socket = connect(port, "127.0.0.1");
      let start = 0;
      let mine = false;
      socket.on("connect", () => {
        start = Date.now();
        for (const [at, text] of writes)
          setTimeout(() => !socket.destroyed && socket.write(text), at);
      });
      socket.on("data", (b: Buffer) => chunks.push([Date.now() - start, b.toString("latin1")]));
      socket.on("error", () => {});
      socket.on("close", () => resolve(mine ? { chunks } : { chunks, closed: Date.now() - start }));
      setTimeout(() => {
        mine = true;
        socket.destroy();
      }, forMs);
    });
  /** The status lines that came back, and when the connection closed after `from` (if it did). */
  const outcome = (seen: { chunks: [number, string][]; closed?: number }, from: number) => {
    const text = seen.chunks.map(([, t]) => t).join("");
    const after = seen.closed === undefined ? undefined : seen.closed - from;
    return {
      answers: text.match(/^HTTP\/1\.1 \d+ [^\r]*/gm) ?? [],
      closed:
        after === undefined
          ? "open"
          : after >= 14_000 && after <= 16_500
            ? "after 15 s"
            : `after ${after} ms`,
    };
  };
  const answeredAt = (seen: { chunks: [number, string][] }) => seen.chunks.at(-1)?.[0] ?? 0;
  it.concurrent.each(targets)(
    "%s",
    async (_, start) => {
      const target = await start();
      try {
        const [again, idle, silent, partial, dripping] = await Promise.all([
          // The next request 10 s after an answer is answered on the same connection.
          watch(
            target.port,
            [
              [0, GET],
              [10_000, GET],
            ],
            12_000,
          ),
          // An idle connection, after an answer.
          watch(target.port, [[0, GET]], 20_000),
          // A connection that sends nothing.
          watch(target.port, [], 20_000),
          // A head that never ends.
          watch(target.port, [[0, "GET /text HTTP/1.1\r\nHost: w"]], 20_000),
          // A head whose bytes keep coming, but not its end.
          watch(
            target.port,
            [
              [0, "GET /text HT"],
              [5_000, "TP/1.1\r\n"],
              [10_000, "Host: w"],
            ],
            20_000,
          ),
        ]);
        expect({
          again: outcome(again, 0),
          idle: outcome(idle, answeredAt(idle)),
          silent: outcome(silent, 0),
          partial: outcome(partial, 0),
          dripping: outcome(dripping, 0),
        }).toEqual({
          again: { answers: ["HTTP/1.1 200 OK", "HTTP/1.1 200 OK"], closed: "open" },
          idle: { answers: ["HTTP/1.1 200 OK"], closed: "after 15 s" },
          silent: { answers: [], closed: "after 15 s" },
          partial: { answers: [], closed: "after 15 s" },
          dripping: { answers: [], closed: "after 15 s" },
        });
      } finally {
        await target.close();
      }
    },
    60_000,
  );
});

describe("P545 a node that drains lets its connections finish, as workerd serve on SIGTERM", () => {
  // workerd serve's drain (kj-hyper's Shutdown): no new connection; an idle one closes; a request
  // in flight is answered with `Connection: close`, an answer already streaming finishes, and
  // each connection then ends; an open WebSocket goes on until it closes; then the server stops.
  // A fleet node's close() is that drain (statewalker/cellb.dev#545).
  const targets: [
    string,
    () => Promise<{ port: number; drain(): Promise<unknown>; close(): Promise<unknown> }>,
  ][] = [
    ["workerd serve (the judge)", startWorkerd],
    ...(["workerd", "celld"] as const).map(
      (format) =>
        [
          `cellb serve, ${format} format`,
          async () => {
            const node = await startFleetNode({
              dir: project(),
              store: memoryObjectStore(),
              node: "a".repeat(32),
              listen: "127.0.0.1:0",
              clusterKey: "k".repeat(64),
              format,
            });
            return {
              port: Number(new URL(node.url).port),
              drain: () => node.close(),
              close: () => node.close(),
            };
          },
        ] as [
          string,
          () => Promise<{ port: number; drain(): Promise<unknown>; close(): Promise<unknown> }>,
        ],
    ),
  ];
  it.each(targets)(
    "%s",
    async (_, start) => {
      const target = await start();
      const until = async (what: () => boolean) => {
        for (let i = 0; i < 1000 && !what(); i++) await new Promise((r) => setTimeout(r, 10));
      };
      const raw = (request: string) => {
        const socket = connect({ port: target.port, host: "127.0.0.1", allowHalfOpen: true });
        const chunks: Buffer[] = [];
        const state = { ended: false, got: () => Buffer.concat(chunks) };
        socket.on("data", (b: Buffer) => chunks.push(b));
        socket.on("end", () => (state.ended = true));
        socket.on("error", () => (state.ended = true));
        socket.once("connect", () => socket.write(request));
        return state;
      };
      const ws = new WebSocket(`ws://127.0.0.1:${target.port}/ws`);
      const messages: string[] = [];
      let closed: [number, string] | undefined;
      ws.on("message", (m: Buffer) => messages.push(String(m)));
      ws.on("close", (code: number, reason: Buffer) => (closed = [code, String(reason)]));
      try {
        await new Promise((r, j) => (ws.once("open", r), ws.once("error", j)));
        // idle, once answered
        const idle = raw("GET /text HTTP/1.1\r\nHost: wire\r\n\r\n");
        await until(() => parse(idle.got(), ["GET"], false)[0]?.complete === true);
        const answered = idle.got().length;
        // in its handler
        const held = raw("GET /hold HTTP/1.1\r\nHost: wire\r\n\r\n");
        for (let i = 0; i < 500 && !messages.includes("entered 1"); i++) {
          ws.send("entered?");
          await new Promise((r) => setTimeout(r, 20));
        }
        // its head and first bytes sent
        const dripped = raw("GET /drip HTTP/1.1\r\nHost: wire\r\n\r\n");
        await until(() => dripped.got().includes("a\n"));
        const draining = target.drain();
        // once the drain closed the idle connection, the Worker lets the others go
        await until(() => idle.ended);
        ws.send("release");
        await until(() => held.ended && dripped.ended && messages.includes("echo release"));
        ws.close(1000, "bye");
        await until(() => closed !== undefined);
        await draining;
        expect({
          idle: { more: idle.got().length - answered, ended: idle.ended },
          held: parse(held.got(), ["GET"], held.ended),
          heldEnded: held.ended,
          dripped: parse(dripped.got(), ["GET"], dripped.ended),
          drippedEnded: dripped.ended,
          messages: messages.filter((m) => !m.startsWith("entered")),
          closed,
        }).toEqual({
          idle: { more: 0, ended: true },
          held: [
            {
              status: "200 OK",
              version: "HTTP/1.1",
              headers: ["connection: close", "content-length: 5", text],
              body: "held\n",
              framing: "length",
              complete: true,
            },
          ],
          heldEnded: true,
          dripped: [
            {
              status: "200 OK",
              version: "HTTP/1.1",
              headers: ["transfer-encoding: chunked"],
              body: "a\nb\n",
              framing: "chunked",
              complete: true,
            },
          ],
          drippedEnded: true,
          messages: ["echo release"],
          closed: [1000, "bye"],
        });
      } finally {
        ws.terminate();
        await target.close();
      }
    },
    60_000,
  );
});

describe("P536 a Worker without a fetch handler", () => {
  // workerd serve: "Handler does not export a fetch() function." is an exception, answered with
  // the bare 500 that closes the connection.
  const empty = () => {
    const dir = mkdtempSync(join(tmpdir(), "p536-empty-"));
    temps.push(dir);
    writeFileSync(join(dir, "index.js"), "export default {};\n");
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({ name: "empty", main: "index.js", compatibility_date: "2026-01-01" }),
    );
    return dir;
  };
  const judge = async () => {
    const dir = empty();
    const port = await freePort();
    writeFileSync(
      join(dir, "config.capnp"),
      `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [ (name = "main", worker = .w) ],
  sockets = [ ( name = "http", address = "127.0.0.1:${port}", http = (), service = "main" ) ],
);
const w :Workerd.Worker = (
  modules = [ (name = "index.js", esModule = embed "index.js") ],
  compatibilityDate = "2026-01-01",
);
`,
    );
    const proc = spawn(bin, ["serve", "config.capnp"], {
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    proc.stdout.on("data", (d: Buffer) => {
      output += d.toString();
    });
    proc.stderr.on("data", (d: Buffer) => {
      output += d.toString();
    });
    for (let i = 0; i < 300; i++) {
      const up = await new Promise<boolean>((res) => {
        const s = connect(port, "127.0.0.1", () => (s.destroy(), res(true)));
        s.on("error", () => res(false));
      });
      if (up) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return {
      port,
      logged: () => output.split("\n"),
      close: async () => {
        const exited = new Promise((r) => proc.once("exit", r));
        proc.kill("SIGKILL");
        await exited;
      },
    };
  };
  const cellb = (format: "workerd" | "celld") => async () => {
    const logs: string[] = [];
    const node = await startFleetNode({
      dir: empty(),
      store: memoryObjectStore(),
      node: "a".repeat(32),
      listen: "127.0.0.1:0",
      clusterKey: "k".repeat(64),
      format,
      log: (message) => logs.push(message),
    });
    return {
      port: Number(new URL(node.url).port),
      logged: () => logs,
      close: () => node.close(),
    };
  };
  // workerd's warning, once per isolate (`logWarningOnce`)
  const WARNING =
    "Received a FetchEvent but we lack a handler for FetchEvents. Did you remember to export a fetch() function?";
  it.each([
    ["workerd serve (the judge)", judge],
    ["cellb serve, workerd format", cellb("workerd")],
    ["cellb serve, celld format", cellb("celld")],
  ] as const)(
    "%s: the closing 500",
    async (_, start) => {
      const target = await start();
      try {
        for (let i = 0; i < 2; i++) {
          const got = await exchange(target.port, [["GET", "/", []]]);
          expect(got).toEqual({
            answers: [
              {
                status: "500 Internal Server Error",
                version: "HTTP/1.1",
                headers: ["connection: close", "content-length: 21"],
                body: "Internal Server Error",
                framing: "length",
                complete: true,
              },
            ],
            connection: "ended",
          });
        }
        const warnings = () => target.logged().filter((line) => line === WARNING).length;
        for (let i = 0; i < 50 && warnings() === 0; i++)
          await new Promise((r) => setTimeout(r, 50));
        expect(warnings()).toBe(1);
      } finally {
        await target.close();
      }
    },
    60_000,
  );
});

describe("P548 R2 and KV bodies keep their length on the wire", () => {
  // workerd frames an R2 object's body and a KV value's stream with `Content-Length`: both come
  // from a service's answer whose length workerd knows (R2GetBodyStream::tryGetLength, kv.c++).
  // The judge runs the project as `workerd serve` runs a wrangler.jsonc, with its local R2 and KV.
  const STORED = `export default {
  async fetch(req, env) {
    const text = "stored body\\n";
    switch (new URL(req.url).pathname) {
      case "/r2":
        await env.BUCKET.put("k", text);
        return new Response((await env.BUCKET.get("k")).body);
      case "/r2-range":
        await env.BUCKET.put("k", text);
        return new Response((await env.BUCKET.get("k", { range: { offset: 7, length: 4 } })).body);
      case "/r2-empty":
        await env.BUCKET.put("e", "");
        return new Response((await env.BUCKET.get("e")).body);
      case "/kv":
        await env.KV.put("k", text);
        return new Response(await env.KV.get("k", "stream"));
      case "/kv-big":
        await env.KV.put("big", "x".repeat(100000));
        return new Response(await env.KV.get("big", "stream"));
    }
    return new Response("not found\\n", { status: 404 });
  },
};
`;
  const stored = () => {
    const dir = mkdtempSync(join(tmpdir(), "p548-"));
    temps.push(dir);
    writeFileSync(join(dir, "index.js"), STORED);
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "stored",
        main: "index.js",
        compatibility_date: "2026-01-01",
        r2_buckets: [{ binding: "BUCKET", bucket_name: "b" }],
        kv_namespaces: [{ binding: "KV", id: "kv" }],
      }),
    );
    return dir;
  };
  const targets: [string, () => Promise<{ port: number; close(): Promise<unknown> }>][] = [
    ["workerd serve (the judge)", () => startWrangler(stored())],
    ...(["workerd", "celld"] as const).map(
      (format) =>
        [
          `cellb serve, ${format} format`,
          async () => {
            const node = await startFleetNode({
              dir: stored(),
              store: memoryObjectStore(),
              node: "a".repeat(32),
              listen: "127.0.0.1:0",
              clusterKey: "k".repeat(64),
              format,
            });
            return { port: Number(new URL(node.url).port), close: () => node.close() };
          },
        ] as [string, () => Promise<{ port: number; close(): Promise<unknown> }>],
    ),
  ];
  const storedCases: Case[] = [
    ...answerKinds("/r2", length(12, "stored body\n"), headOnly("content-length: 12")),
    ...answerKinds("/r2-range", length(4, "body"), headOnly("content-length: 4")),
    ...answerKinds("/r2-empty", length(0, ""), headOnly()),
    ...answerKinds("/kv", length(12, "stored body\n"), headOnly("content-length: 12")),
    ...answerKinds(
      "/kv-big",
      length(100000, "x".repeat(100000)),
      headOnly("content-length: 100000"),
    ),
  ];
  for (const [name, start] of targets)
    describe(name, () => {
      let target: { port: number; close(): Promise<unknown> };
      beforeAll(async () => {
        target = await start();
      }, 60_000);
      afterAll(() => target?.close());
      it.each(storedCases.map((c) => [c.name, c] as const))("%s", async (_, c) => {
        expect(await check(target.port, c)).toEqual(expected(c));
      });
    });
});

/** `workerd serve --experimental` of the wrangler project in `dir`, its state in a directory of its own. */
async function startWrangler(dir: string): Promise<{ port: number; close(): Promise<void> }> {
  const port = await freePort();
  const data = mkdtempSync(join(tmpdir(), "p535-state-"));
  temps.push(data);
  const proc: ChildProcess = spawn(
    bin,
    [
      "serve",
      "--experimental",
      join(dir, "wrangler.jsonc"),
      "-s",
      `http=127.0.0.1:${port}`,
      "--data-dir",
      data,
    ],
    { cwd: dir, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  proc.stdout?.on("data", (b: Buffer) => (output += b));
  proc.stderr?.on("data", (b: Buffer) => (output += b));
  for (let i = 0; !output.includes("Listening on"); i++) {
    if (i > 600 || proc.exitCode !== null) throw new Error(`workerd did not start: ${output}`);
    await new Promise((r) => setTimeout(r, 100));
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
