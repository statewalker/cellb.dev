// What crosses a Worker boundary, as `workerd serve` gives it (statewalker/cellb.dev#274; the
// `worker-api-texts` scenario records workerd itself):
//   - a response without a status text leaves with workerd's reason phrase (`Response::send`:
//     `404 Not Found`, `299 Successful`, `599 Server Error`), and a caller on the far side of a
//     boundary (ctx.exports, a Durable Object's stub, a service binding, the Worker Loader, the
//     assets binding) reads that phrase; one set to "" stays "";
//   - `ctx.exports.default` is the default export's entrypoint, its RPC checked as workerd checks
//     a plain object's;
//   - Worker code cannot change the headers of an incoming request or of a response it received
//     (`TypeError: Can't modify immutable headers.`); copies of them it can.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memoryObjectStore } from "../src/index.js";
import {
  loadNodeProject,
  loadProject,
  nodeSqliteOpener,
  PRIVATE_NETWORK,
  startFleetNode,
} from "../src/node.js";
import { defaultStatusText } from "../src/ws/workers-fetch.js";

const CHILD = `export default {
  fetch(req) {
    const url = new URL(req.url);
    const text = url.searchParams.get("text");
    return new Response("child", {
      status: Number(url.searchParams.get("status")),
      ...(text === null ? {} : { statusText: text }),
    });
  },
};`;

/** A loaded Worker reporting its `exports` (from `cloudflare:workers`) and `ctx.exports`. */
const EXPORTS_CHILD = `import { WorkerEntrypoint, exports } from "cloudflare:workers";
export class Echo extends WorkerEntrypoint {}
export default {
  fetch(req, env, ctx) {
    return Response.json([Object.keys(exports), Object.keys(ctx.exports)]);
  },
};`;

const WORKER = `
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

const CHILD = ${JSON.stringify(CHILD)};
const EXPORTS_CHILD = ${JSON.stringify(EXPORTS_CHILD)};

function answer(req) {
  const url = new URL(req.url);
  const text = url.searchParams.get("text");
  return new Response("answered", {
    status: Number(url.searchParams.get("status") ?? 200),
    ...(text === null ? {} : { statusText: text }),
    headers: { "x-a": "1" },
  });
}

const IMMUTABLE = "Can't modify immutable headers.";
/** What set(), append() and delete() do to \`h\`: "ok", or the message they threw. */
function changes(h) {
  const tried = (f) => {
    try {
      f();
      return "ok";
    } catch (e) {
      return e.message === IMMUTABLE ? "immutable" : e.constructor.name + ": " + e.message;
    }
  };
  return [tried(() => h.set("x-new", "1")), tried(() => h.append("x-new", "2")), tried(() => h.delete("x-a"))];
}

export class Obj extends DurableObject {
  fetch(req) {
    if (new URL(req.url).pathname === "/request") return Response.json(changes(req.headers));
    return answer(req);
  }
}

export class Loop extends WorkerEntrypoint {
  fetch(req) {
    if (new URL(req.url).pathname === "/request") return Response.json(changes(req.headers));
    return answer(req);
  }
  echo(value) {
    return value;
  }
  headersOf(h) {
    return changes(h);
  }
}

export class Zeta extends WorkerEntrypoint {}
export const mid = {
  greet(arg, env, ctx) {
    return "mid " + arg;
  },
};
export function helper() {}

const settled = async (f) => {
  try {
    return { ok: await f() };
  } catch (e) {
    return { error: e.constructor.name + ": " + e.message };
  }
};

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const loaded = () =>
      env.LOADER.get("child", () => ({
        compatibilityDate: "2026-01-01",
        mainModule: "c.js",
        modules: { "c.js": CHILD },
      }));
    switch (url.pathname) {
      case "/reason":
        return answer(req);
      case "/across": {
        const q = url.search;
        const via = {
          loop: () => ctx.exports.Loop.fetch("http://x/reason" + q),
          default: () => ctx.exports.default.fetch("http://x/reason" + q),
          object: () => env.OBJ.getByName("a").fetch("http://x/reason" + q),
          service: () => env.SELF.fetch("http://x/reason" + q),
          loader: () => loaded().getEntrypoint().fetch("http://x/reason" + q),
        };
        const out = {};
        for (const [name, f] of Object.entries(via)) {
          const r = await f();
          out[name] = [r.status, r.statusText, r.url];
          await r.arrayBuffer();
        }
        const asset = await env.ASSETS.fetch("http://x/a.txt");
        const missing = await env.ASSETS.fetch("http://x/missing.txt");
        out.assets = [[asset.status, asset.statusText, asset.url], [missing.status, missing.statusText, missing.url]];
        return Response.json(out);
      }
      case "/outside": {
        const r = await fetch(url.searchParams.get("t"));
        return Response.json([r.status, r.statusText, r.url, changes(r.headers)]);
      }
      // Answers handed on as they came: a server's, a Durable Object's, an entrypoint's.
      case "/through":
        return fetch(url.searchParams.get("t"));
      case "/forward":
        return env.OBJ.getByName("a").fetch(req);
      case "/forward-loop":
        return ctx.exports.Loop.fetch(req);
      case "/exports": {
        const d = ctx.exports.default;
        return Response.json({
          keys: Object.keys(ctx.exports),
          fetch: await settled(async () => {
            const r = await d.fetch("http://x/reason?status=404");
            return [r.status, r.statusText, await r.text()];
          }),
          props: await settled(async () => (await d({ props: { a: 1 } }).fetch("http://x/props")).text()),
          greet: await settled(() => d.greet("a")),
          mid: await settled(() => ctx.exports.mid.greet("b")),
          greetTwo: await settled(() => d.greet("a", "b")),
          wide: await settled(() => d.wide("a")),
          value: await settled(() => d.value(1)),
          missing: await settled(() => d.missing(1)),
          reserved: await settled(() => d.alarm(1)),
        });
      }
      case "/props":
        return new Response(JSON.stringify(ctx.props));
      case "/loaded-exports":
        return env.LOADER.get("exports", () => ({
          compatibilityDate: "2026-01-01",
          mainModule: "e.js",
          modules: { "e.js": EXPORTS_CHILD },
        }))
          .getEntrypoint()
          .fetch(req);
      case "/immutable": {
        const obj = env.OBJ.getByName("i");
        const outside = await fetch(url.searchParams.get("t"));
        const crossed = await ctx.exports.Loop.fetch("http://x/reason");
        const error = Response.error();
        return Response.json({
          request: changes(req.headers),
          requestClone: changes(req.clone().headers),
          requestCopy: changes(new Request(req).headers),
          objectRequest: await (await obj.fetch("http://x/request")).json(),
          loopRequest: await (await ctx.exports.Loop.fetch("http://x/request")).json(),
          object: changes((await obj.fetch("http://x/reason")).headers),
          loop: changes(crossed.headers),
          loopClone: changes(crossed.clone().headers),
          loopCopy: changes(new Response("y", crossed).headers),
          service: changes((await env.SELF.fetch("http://x/reason")).headers),
          loader: changes((await loaded().getEntrypoint().fetch("http://x/reason?status=200")).headers),
          asset: changes((await env.ASSETS.fetch("http://x/a.txt")).headers),
          outside: changes(outside.headers),
          outsideCopy: changes(new Headers(outside.headers)),
          redirect: changes(Response.redirect("http://x/y", 302).headers),
          error: changes(error.headers),
          local: changes(new Response("x").headers),
          rpcResponse: changes((await ctx.exports.Loop.echo(new Response("e"))).headers),
          rpcHeaders: await ctx.exports.Loop.headersOf(req.headers),
          rpcLocalHeaders: await ctx.exports.Loop.headersOf(new Headers()),
        });
      }
    }
    return new Response("not found", { status: 404 });
  },
  greet(arg, env, ctx) {
    return "hi " + arg + " " + typeof env.OBJ + " " + typeof ctx.waitUntil;
  },
  wide(a, b, env, ctx) {
    return "wide";
  },
  value: 42,
};
`;

const dirs: string[] = [];
function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "cellb-worker-api-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "worker-api",
      main: "index.js",
      compatibility_date: "2026-01-01",
      durable_objects: { bindings: [{ name: "OBJ", class_name: "Obj" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Obj"] }],
      services: [{ binding: "SELF", service: "worker-api", entrypoint: "Loop" }],
      worker_loaders: [{ binding: "LOADER" }],
      assets: { directory: "./public", binding: "ASSETS", run_worker_first: true },
    }),
  );
  writeFileSync(join(dir, "index.js"), WORKER);
  mkdirSync(join(dir, "public"));
  writeFileSync(join(dir, "public/a.txt"), "asset");
  return dir;
}

/** A server answering `/r?status=<n>&reason=<text>` with that status line (an empty reason too). */
let server: Server;
let outside = "";
beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://server");
    // `connection: close`: a node hands the answer on with its headers, and ends it so.
    res.writeHead(
      Number(url.searchParams.get("status") ?? 200),
      url.searchParams.get("reason") ?? "Fine",
      { "x-a": "1", connection: "close" },
    );
    res.end("from the server");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  outside = `http://127.0.0.1:${(server.address() as AddressInfo).port}/r`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("P274 workerd's reason phrases", () => {
  it("are workerd's for the statuses it knows, else the status's class", () => {
    expect(
      [100, 200, 204, 299, 306, 404, 418, 425, 451, 499, 500, 509, 599, 0, 600, 99].map(
        defaultStatusText,
      ),
    ).toEqual([
      "Continue",
      "OK",
      "No Content",
      "Successful",
      "Redirection",
      "Not Found",
      "I'm a teapot",
      "Client Error",
      "Unavailable For Legal Reasons",
      "Client Error",
      "Internal Server Error",
      "Server Error",
      "Server Error",
      "",
      "",
      "",
    ]);
  });
});

type Loaded = { fetch(req: Request): Promise<Response>; close(): Promise<void> };
const loaders: [string, () => Promise<Loaded>][] = [
  [
    "loadNodeProject",
    async () => {
      const { runtime } = await loadNodeProject(project(), {
        openSql: nodeSqliteOpener(),
        files: new MemFilesApi(),
        network: PRIVATE_NETWORK,
      });
      return { fetch: (r) => runtime.fetch(r), close: () => runtime.close() };
    },
  ],
  ["loadProject", () => loadProject(project(), { network: PRIVATE_NETWORK })],
];

const IMMUTABLE = ["immutable", "immutable", "immutable"];
const MUTABLE = ["ok", "ok", "ok"];

describe.each(loaders)("P274 what crosses a Worker boundary (%s)", (_name, load) => {
  let worker: Loaded;
  beforeAll(async () => {
    worker = await load();
  }, 60_000);
  afterAll(() => worker?.close());
  const get = (path: string) => worker.fetch(new Request(`http://worker${path}`));
  const status = async (path: string) => {
    const r = await get(path);
    await r.arrayBuffer();
    return [r.status, r.statusText];
  };

  it("a response without a status text leaves with workerd's reason phrase", async () => {
    expect(await status("/reason?status=299")).toEqual([299, "Successful"]);
    expect(await status("/reason?status=404")).toEqual([404, "Not Found"]);
    expect(await status("/reason?status=599")).toEqual([599, "Server Error"]);
    expect(await status("/reason?status=404&text=")).toEqual([404, ""]);
    expect(await status("/reason?status=404&text=Gone")).toEqual([404, "Gone"]);
    expect(await status("/nowhere")).toEqual([404, "Not Found"]);
  });

  it("a caller across a Worker boundary reads the reason phrase it was sent with", async () => {
    const url = (q: string) => `http://x/reason${q}`;
    const across = async (q: string) => (await get(`/across${q}`)).json();
    const unset = await across("?status=299");
    for (const via of ["loop", "default", "object", "service"])
      expect([via, unset[via]]).toEqual([via, [299, "Successful", url("?status=299")]]);
    expect(unset.loader.slice(0, 2)).toEqual([299, "Successful"]);
    expect(unset.assets).toEqual([
      [200, "OK", "http://x/a.txt"],
      [404, "Not Found", "http://x/missing.txt"],
    ]);
    const empty = await across("?status=404&text=");
    for (const via of ["loop", "default", "object", "service", "loader"])
      expect([via, empty[via].slice(0, 2)]).toEqual([via, [404, ""]]);
    const custom = await across("?status=404&text=Gone");
    for (const via of ["loop", "default", "object", "service", "loader"])
      expect([via, custom[via].slice(0, 2)]).toEqual([via, [404, "Gone"]]);
  });

  it("fetch() gives a server's reason phrase as it came, and hands it on so", async () => {
    const t = (q: string) => encodeURIComponent(`${outside}${q}`);
    expect(await (await get(`/outside?t=${t("?status=299")}`)).json()).toEqual([
      299,
      "Fine",
      `${outside}?status=299`,
      IMMUTABLE,
    ]);
    expect(await (await get(`/outside?t=${t("?status=404&reason=")}`)).json()).toEqual([
      404,
      "",
      `${outside}?status=404&reason=`,
      IMMUTABLE,
    ]);
    expect(await status(`/through?t=${t("?status=299")}`)).toEqual([299, "Fine"]);
    expect(await status(`/through?t=${t("?status=404&reason=")}`)).toEqual([404, ""]);
    expect(await status("/forward?status=299")).toEqual([299, "Successful"]);
    expect(await status("/forward-loop?status=404&text=")).toEqual([404, ""]);
  });

  it("ctx.exports.default is the default export's entrypoint, checked as workerd checks it", async () => {
    expect(await (await get("/exports")).json()).toEqual({
      keys: ["default", "mid", "Loop", "Zeta", "Obj", "helper"],
      fetch: { ok: [404, "Not Found", "answered"] },
      props: { ok: '{"a":1}' },
      greet: { ok: "hi a object function" },
      mid: { ok: "mid b" },
      greetTwo: {
        error:
          'TypeError: Attempted to call RPC function "greet" with the wrong number of arguments. When calling a top-level handler function that is not declared as part of a class, you must always send exactly one argument. In order to support variable numbers of arguments, the server must use class-based syntax (extending WorkerEntrypoint) instead.',
      },
      wide: {
        error:
          'TypeError: Cannot call handler function "wide" over RPC because it has the wrong number of arguments. A simple function handler can only be called over RPC if it has exactly the arguments (arg, env, ctx), where only the first argument comes from the client. To support multi-argument RPC functions, use class-based syntax (extending WorkerEntrypoint) instead.',
      },
      value: { error: 'TypeError: "value" is not a function.' },
      missing: { error: 'TypeError: The RPC receiver does not implement the method "missing".' },
      reserved: {
        error: "TypeError: 'alarm' is a reserved method and cannot be called over RPC.",
      },
    });
  });

  it("a loaded Worker's exports hold its default export too, first", async () => {
    // workerd: `[["default","Echo"],["default","Echo"]]`.
    expect(await (await get("/loaded-exports")).json()).toEqual([
      ["default", "Echo"],
      ["default", "Echo"],
    ]);
  });

  it("Worker code cannot change the headers of what it received; copies it can", async () => {
    const t = encodeURIComponent(`${outside}?status=200`);
    expect(await (await get(`/immutable?t=${t}`)).json()).toEqual({
      request: IMMUTABLE,
      requestClone: IMMUTABLE,
      requestCopy: MUTABLE,
      objectRequest: IMMUTABLE,
      loopRequest: IMMUTABLE,
      object: IMMUTABLE,
      loop: IMMUTABLE,
      loopClone: IMMUTABLE,
      loopCopy: MUTABLE,
      service: IMMUTABLE,
      loader: IMMUTABLE,
      asset: IMMUTABLE,
      outside: IMMUTABLE,
      outsideCopy: MUTABLE,
      redirect: IMMUTABLE,
      error: MUTABLE,
      local: MUTABLE,
      rpcResponse: MUTABLE,
      rpcHeaders: IMMUTABLE,
      rpcLocalHeaders: MUTABLE,
    });
  });
});

/**
 * The bytes a server answers to a raw HTTP/1.1 request (latin1: one character per byte), the
 * connection closed by the server once it answered.
 */
function rawExchange(port: number, path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = connect(port, "127.0.0.1", () =>
      socket.write(`GET ${path} HTTP/1.1\r\nHost: worker\r\nConnection: close\r\n\r\n`),
    );
    socket.on("data", (c: Buffer) => chunks.push(c));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("latin1")));
    socket.on("error", reject);
  });
}

describe("P274 on the wire (cellb serve)", () => {
  it("writes workerd's reason phrase in the status line, an empty one as empty", async () => {
    const node = await startFleetNode({
      dir: project(),
      store: memoryObjectStore(),
      node: "a".repeat(32),
      listen: "127.0.0.1:0",
      clusterKey: "k".repeat(64),
      network: PRIVATE_NETWORK,
    });
    try {
      const port = Number(new URL(node.url).port);
      const line = async (path: string) => (await rawExchange(port, path)).split("\r\n")[0];
      expect(await line("/reason?status=299")).toBe("HTTP/1.1 299 Successful");
      expect(await line("/reason?status=599")).toBe("HTTP/1.1 599 Server Error");
      expect(await line("/reason?status=404&text=")).toBe("HTTP/1.1 404 ");
      expect(await line("/reason?status=404&text=Gone")).toBe("HTTP/1.1 404 Gone");
      expect(await line("/forward?status=299")).toBe("HTTP/1.1 299 Successful");
      expect(await line("/forward-loop?status=404&text=")).toBe("HTTP/1.1 404 ");
      const t = (q: string) => encodeURIComponent(`${outside}${q}`);
      expect(await line(`/through?t=${t("?status=299")}`)).toBe("HTTP/1.1 299 Fine");
      expect(await line(`/through?t=${t("?status=404&reason=")}`)).toBe("HTTP/1.1 404 ");
    } finally {
      await node.close();
    }
  }, 60_000);
});
