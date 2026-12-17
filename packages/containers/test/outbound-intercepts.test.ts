// Outbound intercepts (Cloudflare's interceptOutboundHttp / interceptAllOutboundHttp) on Wasmer
// containers in Node: what is intercepted reaches its fetcher intact and streams back; with
// `enableInternet: false` nothing else leaves (other names do not resolve, other addresses refuse).
import { Wasmer } from "@wasmer/sdk/node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createContainer } from "../src/container.ts";
import { type ContainerEngine, wasmerContainerEngine } from "../src/engine.ts";
import { connectEngine, serveEngine } from "../src/rpc.ts";

// A guest HTTP client: python's urllib. Prints "<status> <body>" or "ERR <class> <message>".
const CLIENT = `
import sys, urllib.request
url, method = sys.argv[1], sys.argv[2]
data = sys.argv[3].encode() if len(sys.argv) > 3 else None
req = urllib.request.Request(url, data=data, method=method, headers={"X-Probe": "yes", "Content-Type": "text/plain"})
try:
    with urllib.request.urlopen(req, timeout=30) as r:
        print(r.status, r.headers.get("x-from", "-"), r.read().decode())
except urllib.error.HTTPError as e:
    print(e.code, e.headers.get("x-from", "-"), e.read().decode())
except Exception as e:
    print("ERR", type(e).__name__, e)
`;
// A raw TCP connect, to show that nothing but HTTP to an intercept gets out.
const DIAL = `
import socket, sys
try:
    socket.create_connection((sys.argv[1], int(sys.argv[2])), timeout=10)
    print("connected")
except Exception as e:
    print("ERR", type(e).__name__, e)
`;
const RESOLVE = `
import socket, sys
try:
    print(socket.gethostbyname(sys.argv[1]))
except Exception as e:
    print("ERR", type(e).__name__, e)
`;
const IMAGE = {
  packages: ["python/python"],
  files: { "client.py": CLIENT, "dial.py": DIAL, "resolve.py": RESOLVE },
};

/** A fetcher that echoes what it received, tagged with `name`. */
function echo(name: string) {
  const seen: Request[] = [];
  return {
    seen,
    async fetch(req: Request) {
      seen.push(req.clone());
      const body = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
      return new Response(
        JSON.stringify({
          url: req.url,
          method: req.method,
          probe: req.headers.get("x-probe"),
          type: req.headers.get("content-type"),
          body,
        }),
        { headers: { "x-from": name } },
      );
    },
  };
}

let wasmer: Wasmer;
let engine: ContainerEngine;
beforeAll(async () => {
  wasmer = new Wasmer({ cache: { directory: ".wasmer" } });
  engine = wasmerContainerEngine(wasmer as never, { egress: "host" });
});
afterAll(async () => {
  await engine?.close();
});

async function run(c: ReturnType<typeof createContainer>, ...argv: string[]) {
  const r = await c.exec(["python", ...argv]);
  return r.stdout.trim() || r.stderr.trim();
}

describe("Wasmer: outbound HTTP intercepts", () => {
  it("an intercepted request reaches its fetcher intact, the rest does not leave", async () => {
    const c = createContainer(engine, IMAGE);
    const api = echo("api");
    await c.interceptOutboundHttp("api.example.com", api);
    await c.start();
    try {
      const out = await run(
        c,
        "/workspace/client.py",
        "http://api.example.com/v1/items?q=1",
        "POST",
        "hello body",
      );
      expect(out).toMatch(/^200 api /);
      const got = JSON.parse(out.replace(/^200 api /, ""));
      expect(got).toEqual({
        url: "http://api.example.com/v1/items?q=1",
        method: "POST",
        probe: "yes",
        type: "text/plain",
        body: "hello body",
      });
      // another name does not resolve
      expect(await run(c, "/workspace/resolve.py", "example.org")).toMatch(/^ERR gaierror/);
      expect(await run(c, "/workspace/client.py", "http://example.org/", "GET")).toMatch(
        /^ERR URLError/,
      );
      // an address no intercept covers refuses
      expect(await run(c, "/workspace/dial.py", "1.1.1.1", "80")).toMatch(/^ERR/);
      expect(api.seen).toHaveLength(1);
    } finally {
      await c.destroy();
    }
  });

  it("the response streams back, chunk by chunk", async () => {
    const c = createContainer(engine, IMAGE);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    await c.interceptOutboundHttp("stream.test", {
      async fetch() {
        const enc = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          async start(ctl) {
            ctl.enqueue(enc.encode("first;"));
            await gate; // the guest has the first chunk before the second exists
            ctl.enqueue(enc.encode("second"));
            ctl.close();
          },
        });
        return new Response(body, { headers: { "x-from": "stream" } });
      },
    });
    await c.start();
    try {
      const reader = `
import http.client
c = http.client.HTTPConnection("stream.test", 80, timeout=30)
c.request("GET", "/")
r = c.getresponse()
print(r.getheader("transfer-encoding"), r.read(6).decode(), flush=True)
print(r.read().decode(), flush=True)
`;
      const p = await c.spawn(["python", "-c", reader]);
      const out = p.stdout
        .pipeThrough(new TextDecoderStream() as never as TransformStream<Uint8Array, string>)
        .getReader();
      let text = "";
      while (!text.includes("\n")) text += (await out.read()).value ?? "";
      expect(text).toBe("chunked first;\n");
      release();
      while (!text.endsWith("second\n")) {
        const { value, done } = await out.read();
        if (done) break;
        text += value;
      }
      expect(text).toBe("chunked first;\nsecond\n");
      await p.wait();
    } finally {
      release();
      await c.destroy();
    }
  });

  it("matches hostnames, globs, IPs, IP:port and CIDRs; the first registered wins", async () => {
    const c = createContainer(engine, IMAGE);
    await c.interceptOutboundHttp("db.svc.test", echo("host"));
    await c.interceptOutboundHttp("*.svc.test", echo("glob"));
    await c.interceptOutboundHttp("10.1.2.3", echo("ip"));
    await c.interceptOutboundHttp("10.1.0.0/16", echo("cidr"));
    await c.interceptOutboundHttp("10.1.2.3:8080", echo("ipport"));
    await c.start();
    try {
      const from = async (url: string) =>
        (await run(c, "/workspace/client.py", url, "GET")).split(" ").slice(0, 2).join(" ");
      expect(await from("http://web.svc.test/")).toBe("200 glob");
      expect(await from("http://db.svc.test/")).toBe("200 host");
      expect(await from("http://10.1.9.9/")).toBe("200 cidr");
      expect(await from("http://10.1.2.3/")).toBe("200 ip");
      expect(await from("http://10.1.2.3:8080/")).toBe("200 ipport");
      // an address without a port covers port 80 only
      expect(await from("http://db.svc.test:8081/")).toMatch(/^ERR/);
    } finally {
      await c.destroy();
    }
  });

  it("interceptAllOutboundHttp takes every name; intercepts registered before it win", async () => {
    const c = createContainer(engine, IMAGE);
    await c.interceptOutboundHttp("special.test", echo("special"));
    await c.interceptAllOutboundHttp(echo("all"));
    await c.start();
    try {
      expect(await run(c, "/workspace/client.py", "http://anything.example/", "GET")).toMatch(
        /^200 all /,
      );
      expect(await run(c, "/workspace/client.py", "http://special.test/", "GET")).toMatch(
        /^200 special /,
      );
    } finally {
      await c.destroy();
    }
  });

  it("an intercept added while running takes effect; registering it again replaces it", async () => {
    const c = createContainer(engine, IMAGE);
    await c.start();
    try {
      expect(await run(c, "/workspace/client.py", "http://late.test/", "GET")).toMatch(/^ERR/);
      await c.interceptOutboundHttp("late.test", echo("one"));
      expect(await run(c, "/workspace/client.py", "http://late.test/", "GET")).toMatch(/^200 one /);
      await c.interceptOutboundHttp("late.test", echo("two"));
      expect(await run(c, "/workspace/client.py", "http://late.test/", "GET")).toMatch(/^200 two /);
    } finally {
      await c.destroy();
    }
  });

  it("a large upload reaches the fetcher whole (the socket's backpressure holds)", async () => {
    const c = createContainer(engine, IMAGE);
    let got = -1;
    await c.interceptOutboundHttp("up.test", {
      async fetch(req) {
        got = (await req.arrayBuffer()).byteLength;
        return new Response(String(got));
      },
    });
    await c.start();
    try {
      const r = await c.exec([
        "python",
        "-c",
        "import urllib.request; print(urllib.request.urlopen(urllib.request.Request('http://up.test/', data=b'u' * (8 << 20), method='POST'), timeout=60).read().decode())",
      ]);
      expect(r.stdout.trim()).toBe(String(8 << 20));
      expect(got).toBe(8 << 20);
    } finally {
      await c.destroy();
    }
  });

  it("refuses a malformed address when it is registered, and keeps nothing", async () => {
    const early = createContainer(engine, IMAGE);
    await expect(early.interceptOutboundHttp("http://bad", echo("bad"))).rejects.toThrow(TypeError);
    await early.start();
    await early.destroy();
  });

  it("interceptOutboundHttps: TLS terminated with the engine's CA, the request intact", async () => {
    const c = createContainer(engine, IMAGE);
    const api = echo("tls");
    await c.interceptOutboundHttps("api.example.com", api);
    await c.interceptOutboundHttp("plain.test", echo("plain"));
    await c.start();
    try {
      const out = await run(
        c,
        "/workspace/client.py",
        "https://api.example.com/v1/items?q=1",
        "POST",
        "secret body",
      );
      expect(out).toMatch(/^200 tls /);
      expect(JSON.parse(out.replace(/^200 tls /, ""))).toEqual({
        url: "https://api.example.com/v1/items?q=1",
        method: "POST",
        probe: "yes",
        type: "text/plain",
        body: "secret body",
      });
      // HTTPS to a host only an HTTP intercept names, and HTTP to an HTTPS-only one: refused
      expect(await run(c, "/workspace/client.py", "https://plain.test/", "GET")).toMatch(/^ERR/);
      expect(await run(c, "/workspace/client.py", "http://api.example.com/", "GET")).toMatch(
        /^ERR/,
      );
      // a large response streams back through the TLS records
      await c.interceptOutboundHttps("big.test", {
        fetch: async () => new Response("x".repeat(200_000)),
      });
      const big = await c.exec([
        "python",
        "-c",
        "import urllib.request; print(len(urllib.request.urlopen('https://big.test/', timeout=30).read()))",
      ]);
      expect(big.stdout.trim()).toBe("200000");
    } finally {
      await c.destroy();
    }
  });

  it("a guest that does not trust the CA gets no decrypted connection", async () => {
    const c = createContainer(engine, {
      ...IMAGE,
      files: { ...IMAGE.files, "other.crt": "" },
      env: { SSL_CERT_FILE: "/workspace/other.crt" },
    });
    const api = echo("tls");
    await c.interceptOutboundHttps("api.example.com", api);
    await c.start();
    try {
      expect(await run(c, "/workspace/client.py", "https://api.example.com/", "GET")).toMatch(
        /^ERR URLError .*CERTIFICATE_VERIFY_FAILED/,
      );
      expect(api.seen).toHaveLength(0);
    } finally {
      await c.destroy();
    }
  });

  it("a fetcher across a MessagePort (the engine in another thread) gets the request", async () => {
    const { port1, port2 } = new MessageChannel();
    serveEngine(port1, engine);
    const remote = connectEngine(port2);
    const c = createContainer(remote, IMAGE);
    const api = echo("remote");
    await c.interceptOutboundHttp("api.example.com", api);
    await c.start();
    try {
      const out = await run(c, "/workspace/client.py", "http://api.example.com/x", "PUT", "data");
      expect(out).toMatch(/^200 remote /);
      expect(JSON.parse(out.replace(/^200 remote /, ""))).toMatchObject({
        method: "PUT",
        probe: "yes",
        body: "data",
      });
      await c.interceptOutboundHttp("late.test", echo("late"));
      expect(await run(c, "/workspace/client.py", "http://late.test/", "GET")).toMatch(
        /^200 late /,
      );
    } finally {
      await c.destroy();
      port1.close();
      port2.close();
    }
  });

  it("with enableInternet, unmatched traffic follows the engine's egress", async () => {
    const c = createContainer(engine, IMAGE);
    await c.interceptOutboundHttp("api.example.com", echo("api"));
    await c.start({ enableInternet: true });
    try {
      expect(await run(c, "/workspace/client.py", "http://api.example.com/", "GET")).toMatch(
        /^200 api /,
      );
      // a real name resolves and connects through the host
      expect(await run(c, "/workspace/resolve.py", "example.com")).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
      expect(await run(c, "/workspace/dial.py", "example.com", "80")).toBe("connected");
      // an intercepted name on a port no intercept covers goes out too
      await c.interceptOutboundHttp("example.com", echo("example"));
      expect(await run(c, "/workspace/client.py", "http://example.com/", "GET")).toMatch(
        /^200 example /,
      );
      expect(await run(c, "/workspace/dial.py", "example.com", "443")).toBe("connected");
    } finally {
      await c.destroy();
    }
  });

  it("an engine without egress still refuses enableInternet, intercepts or not", async () => {
    const closed = wasmerContainerEngine(wasmer as never);
    const c = createContainer(closed, IMAGE);
    await c.interceptOutboundHttp("api.example.com", echo("api"));
    await expect(c.start({ enableInternet: true })).rejects.toThrow(/egress/);
  });
});
