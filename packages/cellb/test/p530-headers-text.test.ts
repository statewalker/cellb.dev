// Header values and status texts of any text, as on workerd (statewalker/cellb.dev#530). workerd's
// Headers keeps a value as the UTF-8 of the text Worker code set (kj::HttpHeaders) and gives that
// text back, and its Response refuses only control characters in a status text; a host's Fetch
// classes hold byte strings and refuse a character above U+00FF. What reaches the client is the
// UTF-8, and incoming bytes reach Worker code decoded as workerd decodes them.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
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

const WORKER = `
import { DurableObject } from "cloudflare:workers";

const outcome = (f) => {
  try {
    return { ok: f() };
  } catch (e) {
    return { error: e.constructor.name + ": " + e.message };
  }
};
const all = (h) => [...h];

const CHILD = \`export default {
  fetch(req) {
    return new Response("child", {
      status: 201,
      statusText: "€ é",
      headers: { "x-child": req.headers.get("x-text") + " 東京", "x-made": new Headers({ a: "é" }).get("a") },
    });
  },
};\`;

export class Echo extends DurableObject {
  fetch(req) {
    return new Response("do", {
      statusText: "€ é",
      headers: { "x-do": req.headers.get("x-text") + " 東京" },
    });
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    switch (url.pathname) {
      case "/texts":
        return Response.json({
          headers: outcome(() => new Headers({ "x-t": "€ 東京" }).get("x-t")),
          latin1: outcome(() => new Headers([["x-t", "é"]]).get("x-t")),
          request: outcome(() => new Request("http://x/", { headers: { "x-t": "€" } }).headers.get("x-t")),
          response: outcome(() => {
            const r = new Response("x", { status: 400, statusText: "€", headers: { "x-t": "€" } });
            return [r.status, r.statusText, r.headers.get("x-t")];
          }),
          statusTexts: outcome(() =>
            ["é", "a\\tb", "a\\x7fb", " a "].map((t) => new Response("x", { statusText: t }).statusText),
          ),
          copied: outcome(() => {
            const r = new Response("y", new Response("x", { status: 202, statusText: "é", headers: { a: "€" } }));
            return [r.status, r.statusText, all(r.headers), r.clone().statusText];
          }),
          requestCopies: outcome(() => {
            const r = new Request("http://x/", { headers: { a: "€" } });
            return [all(new Request(r).headers), all(r.clone().headers), all(new Request("http://y/", r).headers)];
          }),
          json: outcome(() => {
            const r = Response.json({ a: "€" }, { statusText: "€", headers: { x: "東京" } });
            return [r.statusText, all(r.headers)];
          }),
          mutated: outcome(() => {
            const h = new Headers({ a: "x" });
            h.set("a", "€");
            h.append("a", "é");
            h.append("set-cookie", "c=€");
            h.append("set-cookie", "d=é");
            const seen = [];
            h.forEach((v, k) => seen.push(k + "=" + v));
            return [h.get("a"), h.getSetCookie(), [...h.values()], seen];
          }),
          trimmed: outcome(() => new Headers({ x: " \\t€\\t " }).get("x")),
          badStatusText: outcome(() => new Response("x", { statusText: "a\\x01b" })),
          badValue: outcome(() => new Headers({ x: "a\\nb" })),
          badName: outcome(() => new Headers({ "a b": "v" })),
          instances: outcome(() => [
            req.headers instanceof Headers,
            new Response("x").headers instanceof Headers,
            new Headers() instanceof Headers,
            req instanceof Request,
            new Response("x") instanceof Response,
          ]),
        });
      case "/echo":
        return Response.json({
          text: req.headers.get("x-text"),
          lone: req.headers.get("x-lone"),
          copied: new Headers(req.headers).get("x-text"),
        });
      case "/reply":
        return new Response("r", {
          status: 299,
          statusText: "€ é",
          headers: { "x-text": "€", "x-tokyo": "東京", "x-ascii": "plain" },
        });
      case "/fetch": {
        const r = await fetch(url.searchParams.get("t"), { headers: { "x-text": "€ 東京" } });
        return Response.json({
          status: r.status,
          statusText: r.statusText,
          text: r.headers.get("x-text"),
          lone: r.headers.get("x-lone"),
          ascii: r.headers.get("x-ascii"),
          body: await r.text(),
        });
      }
      // A platform binding takes Worker code's text, and answers as workerd's Response.
      case "/assets": {
        const r = await env.ASSETS.fetch("http://worker/a.txt", { headers: { "x-text": "€ 東京" } });
        return Response.json({
          status: r.status,
          type: r.headers.get("content-type"),
          isResponse: r instanceof Response,
          body: await r.text(),
        });
      }
      case "/do": {
        const r = await env.ECHO.getByName("a").fetch("http://do/", { headers: { "x-text": "€" } });
        return Response.json({ statusText: r.statusText, text: r.headers.get("x-do") });
      }
      case "/loaded": {
        const w = env.LOADER.get("c1", () => ({
          compatibilityDate: "2026-01-01",
          mainModule: "c.js",
          modules: { "c.js": CHILD },
        }));
        const r = await w.getEntrypoint().fetch(new Request("http://child/", { headers: { "x-text": "€" } }));
        return Response.json({
          status: r.status,
          statusText: r.statusText,
          child: r.headers.get("x-child"),
          made: r.headers.get("x-made"),
        });
      }
    }
    return new Response("not found", { status: 404 });
  },
};
`;

const latin1 = (text: string) => Buffer.from(text, "utf8").toString("latin1");
const dirs: string[] = [];
function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "cellb-headers-text-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "headers-text",
      main: "index.js",
      compatibility_date: "2026-01-01",
      durable_objects: { bindings: [{ name: "ECHO", class_name: "Echo" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Echo"] }],
      worker_loaders: [{ binding: "LOADER" }],
      assets: { directory: "./public", binding: "ASSETS" },
    }),
  );
  writeFileSync(join(dir, "index.js"), WORKER);
  mkdirSync(join(dir, "public"));
  writeFileSync(join(dir, "public/a.txt"), "asset");
  return dir;
}

/** A server answering with the UTF-8 of "€" and a lone 0xE9 (a byte workerd reads as U+FFFD). */
let server: Server;
let received: IncomingHttpHeaders = {};
beforeAll(async () => {
  server = createServer((req, res) => {
    received = req.headers;
    // Node writes a reason phrase and header values as latin1: one byte per character.
    res.writeHead(299, latin1("€"), {
      "x-text": latin1("€ 東京"),
      "x-lone": "\xe9",
      "x-ascii": "plain",
    });
    res.end("from the server");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const TEXTS = {
  headers: { ok: "€ 東京" },
  latin1: { ok: "é" },
  request: { ok: "€" },
  response: { ok: [400, "€", "€"] },
  statusTexts: { ok: ["é", "a\tb", "a\x7fb", " a "] },
  copied: {
    ok: [
      202,
      "é",
      [
        ["a", "€"],
        ["content-type", "text/plain;charset=UTF-8"],
      ],
      "é",
    ],
  },
  requestCopies: { ok: [[["a", "€"]], [["a", "€"]], [["a", "€"]]] },
  json: {
    ok: [
      "€",
      [
        ["content-type", "application/json"],
        ["x", "東京"],
      ],
    ],
  },
  mutated: {
    ok: [
      "€, é",
      ["c=€", "d=é"],
      ["€, é", "c=€", "d=é"],
      ["a=€, é", "set-cookie=c=€", "set-cookie=d=é"],
    ],
  },
  trimmed: { ok: "€" },
  badStatusText: { error: "TypeError: Invalid statusText" },
  badValue: { error: "TypeError: Invalid header value." },
  badName: { error: "TypeError: Invalid header name." },
  instances: { ok: [true, true, true, true, true] },
};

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

describe.each(loaders)("P530 header values and status texts of any text (%s)", (_name, load) => {
  let worker: Loaded;
  beforeAll(async () => {
    worker = await load();
  }, 60_000);
  afterAll(() => worker?.close());
  const get = (path: string, headers?: Record<string, string>) =>
    worker.fetch(new Request(`http://worker${path}`, { headers }));

  it("Worker code sets and reads any text, with workerd's refusals", async () => {
    expect(await (await get("/texts")).json()).toEqual(TEXTS);
  });

  it("a response's texts leave as their UTF-8", async () => {
    const res = await get("/reply");
    expect(res.status).toBe(299);
    expect(res.statusText).toBe(latin1("€ é"));
    expect(res.headers.get("x-text")).toBe(latin1("€"));
    expect(res.headers.get("x-tokyo")).toBe(latin1("東京"));
    expect(res.headers.get("x-ascii")).toBe("plain");
    expect(await res.text()).toBe("r");
  });

  it("incoming bytes reach Worker code decoded as UTF-8, a lone byte as U+FFFD", async () => {
    const res = await get("/echo", { "x-text": latin1("€"), "x-lone": "\xe9" });
    expect(await res.json()).toEqual({ text: "€", lone: "\ufffd", copied: "€" });
  });

  it("fetch() sends the UTF-8 and reads the server's bytes as workerd does", async () => {
    const res = await get(`/fetch?t=http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    expect(await res.json()).toEqual({
      status: 299,
      // workerd reads a reason phrase that is not ASCII as "".
      statusText: "",
      text: "€ 東京",
      lone: "\ufffd",
      ascii: "plain",
      body: "from the server",
    });
    expect(Buffer.from(received["x-text"] as string, "latin1").toString("utf8")).toBe("€ 東京");
  });

  it("the assets binding takes headers of any text", async () => {
    expect(await (await get("/assets")).json()).toEqual({
      status: 200,
      type: "text/plain; charset=utf-8",
      isResponse: true,
      body: "asset",
    });
  });

  it("a Durable Object stub's fetch carries the texts both ways", async () => {
    expect(await (await get("/do")).json()).toEqual({ statusText: "€ é", text: "€ 東京" });
  });

  it("loaded code in its isolate has workerd's Headers, Request and Response", async () => {
    expect(await (await get("/loaded")).json()).toEqual({
      status: 201,
      statusText: "€ é",
      child: "€ 東京",
      made: "é",
    });
  });
});

/** The bytes a server answers to a raw HTTP/1.1 request (latin1: one character per byte). */
function rawExchange(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = connect(port, "127.0.0.1", () => socket.end(Buffer.from(request, "latin1")));
    socket.on("data", (c: Buffer) => chunks.push(c));
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("latin1")));
    socket.on("error", reject);
  });
}

describe("P530 on the wire (cellb serve)", () => {
  it("sends a response's texts as UTF-8 and decodes a request's bytes", async () => {
    // A node of workerd's cluster, the format of a new bucket (celld's under
    // CELLB_STORAGE_FORMAT=celld).
    const node = await startFleetNode({
      dir: project(),
      store: memoryObjectStore(),
      node: "a".repeat(32),
      listen: "127.0.0.1:0",
      clusterKey: "k".repeat(64),
    });
    try {
      const port = Number(new URL(node.url).port);
      const reply = await rawExchange(
        port,
        "GET /reply HTTP/1.1\r\nHost: worker\r\nConnection: close\r\n\r\n",
      );
      expect(reply.split("\r\n")[0]).toBe(`HTTP/1.1 299 ${latin1("€ é")}`);
      expect(reply).toContain(`\r\nx-text: ${latin1("€")}\r\n`);
      expect(reply).toContain(`\r\nx-tokyo: ${latin1("東京")}\r\n`);
      const echo = await rawExchange(
        port,
        `GET /echo HTTP/1.1\r\nHost: worker\r\nx-text: ${latin1("€")}\r\nx-lone: \xe9\r\nConnection: close\r\n\r\n`,
      );
      // Response.json()'s body, its length known: sent with `Content-Length`, as workerd frames
      // it (statewalker/cellb.dev#536).
      const head = echo.slice(0, echo.indexOf("\r\n\r\n"));
      const json = echo.slice(echo.indexOf("\r\n\r\n") + 4);
      expect(head).toContain(`\r\nContent-Length: ${json.length}\r\n`);
      expect(JSON.parse(Buffer.from(json, "latin1").toString("utf8"))).toEqual({
        text: "€",
        lone: "\ufffd",
        copied: "€",
      });
    } finally {
      await node.close();
    }
  }, 60_000);
});
