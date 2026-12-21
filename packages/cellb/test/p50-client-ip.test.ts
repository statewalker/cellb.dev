// request.cf.clientIp is the TCP peer's socket address, as workerd serve gives it
// (listen/mod.rs's peer_cf_blob: Rust's `SocketAddr`, port included; forwarding headers ignored)
// (statewalker/cellb.dev#517).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  clientIpOf,
  createCellRuntime,
  memoryObjectStore,
  withClientAddress,
} from "../src/index.js";
import { nodeSqliteOpener, startFleetNode } from "../src/node.js";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "cellb-client-ip-"));
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({ name: "client-ip", main: "index.js", compatibility_date: "2026-01-01" }),
  );
  writeFileSync(
    join(dir, "index.js"),
    `export default {
      fetch(request) {
        if (request.headers.get("upgrade") === "websocket") {
          const pair = new WebSocketPair();
          pair[1].accept();
          pair[1].send(request.cf.clientIp);
          return new Response(null, { status: 101, webSocket: pair[0] });
        }
        return Response.json(request.cf);
      },
    };`,
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** GET `url` from a known local port: the peer address the server sees. */
const getFrom = (url: string, headers: Record<string, string> = {}) =>
  new Promise<{ cf: unknown; localPort: number }>((resolve, reject) => {
    const req = httpRequest(url, { headers, agent: false }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ cf: JSON.parse(body), localPort }));
    });
    let localPort = 0;
    req.on("socket", (s) => s.on("connect", () => (localPort = s.localPort ?? 0)));
    req.on("error", reject);
    req.end();
  });

describe("P50 request.cf.clientIp is the connecting peer's address, as on workerd serve", () => {
  it("spells a socket address as Rust's SocketAddr: IPv4 bare, IPv6 in brackets, port included", () => {
    expect(clientIpOf({ address: "127.0.0.1", port: 52144, family: "IPv4" })).toBe(
      "127.0.0.1:52144",
    );
    expect(clientIpOf({ address: "::1", port: 52144, family: "IPv6" })).toBe("[::1]:52144");
    expect(clientIpOf({ address: "::ffff:127.0.0.1", port: 7, family: "IPv6" })).toBe(
      "[::ffff:127.0.0.1]:7",
    );
    expect(clientIpOf({ address: "2001:db8::2", port: 1 })).toBe("[2001:db8::2]:1");
  });

  it("a request handed to the runtime with no peer: the local host stands for it", async () => {
    const rt = createCellRuntime({
      worker: { default: { fetch: (r: Request) => Response.json((r as { cf?: unknown }).cf) } },
      durableObjects: {},
      openSql: nodeSqliteOpener(),
    });
    try {
      expect(await (await rt.fetch(new Request("http://x/"))).json()).toEqual({
        clientIp: "127.0.0.1:0",
      });
      const given = withClientAddress(new Request("http://x/"), { address: "10.0.0.9", port: 4 });
      expect(await (await rt.fetch(given)).json()).toEqual({ clientIp: "10.0.0.9:4" });
    } finally {
      await rt.close();
    }
  });

  for (const format of ["celld", "workerd"] as const)
    it(`cellb serve (${format} format): the peer's address and port, X-Forwarded-For ignored`, async () => {
      const node = await startFleetNode({
        dir,
        store: memoryObjectStore(),
        node: format === "workerd" ? "a".repeat(32) : "a",
        listen: "127.0.0.1:0",
        format,
        clusterKey: format === "workerd" ? "k".repeat(64) : undefined,
      });
      try {
        const { cf, localPort } = await getFrom(`${node.url}/`, {
          "x-forwarded-for": "203.0.113.7",
          "cf-connecting-ip": "203.0.113.8",
        });
        expect(cf).toEqual({ clientIp: `127.0.0.1:${localPort}` });
        const ws = new WebSocket(`${node.url.replace("http", "ws")}/`);
        const first = await new Promise<string>((resolve, reject) => {
          ws.once("message", (m) => resolve(String(m)));
          ws.once("error", reject);
        });
        expect(first).toBe(
          `127.0.0.1:${(ws as unknown as { _socket: { localPort: number } })._socket.localPort}`,
        );
        ws.close();
      } finally {
        await node.close();
      }
    });
});
