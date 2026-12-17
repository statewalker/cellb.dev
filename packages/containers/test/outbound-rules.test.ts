// The parts of outbound intercepts that need no container: which rule an address hits
// (src/outbound/rules.ts), the HTTP/1.1 server an intercepted connection talks to
// (src/outbound/http1.ts), and a fetcher across a MessagePort (src/outbound/fetcher-port.ts).
import { describe, expect, it } from "vitest";
import { portFetcher, servePortFetcher } from "../src/outbound/fetcher-port.ts";
import { serveHttp1 } from "../src/outbound/http1.ts";
import { InterceptTable, parseAddr } from "../src/outbound/rules.ts";
import { InterceptBridge } from "../src/outbound/wasmer-bridge.ts";

const f = (name: string) => ({ name, fetch: async () => new Response(name) });
const nameOf = (
  t: InterceptTable,
  kind: "http" | "https",
  d: Parameters<InterceptTable["match"]>[1],
) => (t.match(kind, d)?.fetcher as { name?: string } | undefined)?.name;

describe("intercept addresses", () => {
  it("parses hostnames, globs, IPs, ports, CIDRs and *; refuses the rest", () => {
    for (const ok of [
      "api.example.com",
      "API.Example.com.",
      "*.example.com",
      "api.example.com:8080",
      "10.0.0.1",
      "10.0.0.1:8080",
      "fd00::1",
      "[fd00::1]:8080",
      "10.0.0.0/8",
      "fd00::/8",
      "*",
    ])
      expect(() => parseAddr(ok), ok).not.toThrow();
    for (const bad of ["", "http://x", "a b", "10.0.0.0/33", "x:0", "x:70000", "[zz]:1", "a/b"])
      expect(() => parseAddr(bad), bad).toThrow(TypeError);
  });

  it("an address without a port covers the scheme's default port; the first registered wins", () => {
    const t = new InterceptTable();
    t.set({ kind: "http", addr: "db.svc.test", fetcher: f("host") });
    t.set({ kind: "http", addr: "*.svc.test", fetcher: f("glob") });
    t.set({ kind: "http", addr: "10.1.0.0/16", fetcher: f("cidr") });
    t.set({ kind: "http", addr: "10.1.2.3", fetcher: f("ip") });
    t.set({ kind: "http", addr: "10.1.2.3:8080", fetcher: f("ipport") });
    t.set({ kind: "https", addr: "secure.test", fetcher: f("tls") });
    expect(nameOf(t, "http", { host: "db.svc.test", port: 80 })).toBe("host");
    expect(nameOf(t, "http", { host: "a.b.svc.test", port: 80 })).toBe("glob");
    expect(nameOf(t, "http", { host: "svc.test", port: 80 })).toBeUndefined();
    expect(nameOf(t, "http", { host: "db.svc.test", port: 8080 })).toBeUndefined();
    expect(nameOf(t, "http", { ip: "10.1.2.3", port: 80 })).toBe("cidr");
    expect(nameOf(t, "http", { ip: "10.1.2.3", port: 8080 })).toBe("ipport");
    expect(nameOf(t, "http", { ip: "10.2.0.1", port: 80 })).toBeUndefined();
    expect(nameOf(t, "https", { host: "secure.test", port: 443 })).toBe("tls");
    expect(nameOf(t, "https", { host: "secure.test", port: 80 })).toBeUndefined();
    expect(nameOf(t, "http", { host: "secure.test", port: 80 })).toBeUndefined();
  });

  it("re-registering an address replaces its fetcher in place; * covers every name", () => {
    const t = new InterceptTable();
    t.set({ kind: "http", addr: "a.test", fetcher: f("one") });
    t.set({ kind: "http", addr: "*", fetcher: f("all") });
    t.set({ kind: "http", addr: "A.TEST", fetcher: f("two") });
    expect(t.size).toBe(2);
    expect(nameOf(t, "http", { host: "a.test", port: 80 })).toBe("two");
    expect(nameOf(t, "http", { host: "b.test", port: 80 })).toBe("all");
    expect(nameOf(t, "http", { ip: "1.2.3.4", port: 80 })).toBe("all");
    expect(nameOf(t, "http", { host: "b.test", port: 8080 })).toBeUndefined();
    expect(t.names("anything.example")).toBe(true);
  });

  it("* is the fallback: a rule registered after it still takes what it covers", () => {
    const t = new InterceptTable();
    t.set({ kind: "http", addr: "*", fetcher: f("all") });
    t.set({ kind: "http", addr: "a.test", fetcher: f("a") });
    t.set({ kind: "http", addr: "10.0.0.0/8", fetcher: f("net") });
    expect(nameOf(t, "http", { host: "a.test", port: 80 })).toBe("a");
    expect(nameOf(t, "http", { ip: "10.1.1.1", port: 80 })).toBe("net");
    expect(nameOf(t, "http", { host: "b.test", port: 80 })).toBe("all");
  });

  it("only names a rule covers resolve; IP rules make no name resolve", () => {
    const t = new InterceptTable();
    t.set({ kind: "http", addr: "10.0.0.0/8", fetcher: f("cidr") });
    t.set({ kind: "https", addr: "*.api.test", fetcher: f("tls") });
    expect(t.names("x.api.test")).toBe(true);
    expect(t.names("api.test")).toBe(false);
    expect(t.names("example.org")).toBe(false);
    expect(nameOf(t, "http", { ip: "::ffff:10.1.1.1", port: 80 })).toBe("cidr");
  });
});

/** A connection to serveHttp1: the guest's bytes in, the server's bytes out. */
function connect(handle: (r: Request) => Promise<Response>, port = 80) {
  const toServer = new TransformStream<Uint8Array, Uint8Array>();
  const fromServer = new TransformStream<Uint8Array, Uint8Array>();
  const done = serveHttp1({ readable: toServer.readable, writable: fromServer.writable }, handle, {
    scheme: "http",
    host: "api.test",
    port,
  });
  const w = toServer.writable.getWriter();
  const send = (s: string) => w.write(new TextEncoder().encode(s));
  const read = async () => {
    let out = "";
    const r = fromServer.readable.getReader();
    for (;;) {
      const { value, done } = await r.read();
      if (done) return out;
      out += new TextDecoder().decode(value);
    }
  };
  return { send, end: () => w.close(), read, done };
}

describe("serveHttp1", () => {
  it("hands each request to the fetcher intact: method, headers, chunked body; keep-alive", async () => {
    const seen: { url: string; method: string; probe: string | null; body: string }[] = [];
    const c = connect(async (req) => {
      seen.push({
        url: req.url,
        method: req.method,
        probe: req.headers.get("x-probe"),
        body: req.method === "GET" ? "" : await req.text(),
      });
      return new Response(`ok ${seen.length}`, { headers: { "content-length": "4" } });
    });
    const out = c.read();
    await c.send(
      "POST /a?q=1 HTTP/1.1\r\nHost: api.test\r\nX-Probe: yes\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n",
    );
    await c.send("GET /b HTTP/1.1\r\nHost: api.test\r\nConnection: close\r\n\r\n");
    const text = await out;
    expect(seen).toEqual([
      { url: "http://api.test/a?q=1", method: "POST", probe: "yes", body: "hello world" },
      { url: "http://api.test/b", method: "GET", probe: null, body: "" },
    ]);
    expect(text).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
    expect(text).toContain("connection: keep-alive\r\n\r\nok 1");
    expect(text).toContain("connection: close\r\n\r\nok 2");
  });

  it("the URL is where the guest connected, whatever its Host header or request target claim", async () => {
    const urls: string[] = [];
    const c = connect(async (req) => {
      urls.push(req.url);
      return new Response("");
    }, 8080);
    const out = c.read();
    await c.send("GET /x HTTP/1.1\r\nHost: evil.test\r\n\r\n");
    await c.send("GET http://evil.test/y HTTP/1.1\r\nConnection: close\r\n\r\n");
    await out;
    expect(urls).toEqual(["http://api.test:8080/x", "http://api.test:8080/y"]);
  });

  it("streams a response with no length back chunked; a failing fetcher is a 502", async () => {
    const c = connect(async (req) => {
      if (req.url.endsWith("/fail")) throw new Error("boom");
      return new Response(
        new ReadableStream({
          start(ctl) {
            ctl.enqueue(new TextEncoder().encode("ab"));
            ctl.enqueue(new TextEncoder().encode("cde"));
            ctl.close();
          },
        }),
      );
    });
    const out = c.read();
    await c.send("GET / HTTP/1.1\r\n\r\n");
    await c.send("GET /fail HTTP/1.1\r\nConnection: close\r\n\r\n");
    const text = await out;
    expect(text).toContain("transfer-encoding: chunked\r\n");
    expect(text).toContain("\r\n\r\n2\r\nab\r\n3\r\ncde\r\n0\r\n\r\n");
    expect(text).toMatch(/HTTP\/1\.1 502 [^\r]*\r\n[\s\S]*the intercept failed: boom/);
  });

  it("answers a malformed request with 400 and closes", async () => {
    const c = connect(async () => new Response("never"));
    const out = c.read();
    await c.send("NOT HTTP\r\n\r\n");
    expect(await out).toMatch(/^HTTP\/1\.1 400 /);
  });
});

describe("a fetcher across a MessagePort", () => {
  it("carries the request, and streams the response back", async () => {
    const port = servePortFetcher({
      async fetch(req) {
        const body = await req.text();
        return new Response(
          new ReadableStream({
            start(ctl) {
              ctl.enqueue(new TextEncoder().encode(`${req.method} ${req.url} `));
              ctl.enqueue(new TextEncoder().encode(`${req.headers.get("x-a")} ${body}`));
              ctl.close();
            },
          }),
          { status: 201, headers: { "x-from": "far" } },
        );
      },
    });
    const fetcher = portFetcher(port);
    try {
      const res = await fetcher.fetch(
        new Request("http://api.test/p", { method: "PUT", headers: { "x-a": "1" }, body: "data" }),
      );
      expect(res.status).toBe(201);
      expect(res.headers.get("x-from")).toBe("far");
      expect(await res.text()).toBe("PUT http://api.test/p 1 data");
      const failing = portFetcher(
        servePortFetcher({
          fetch: async () => {
            throw new Error("nope");
          },
        }),
      );
      await expect(failing.fetch(new Request("http://x/"))).rejects.toThrow("nope");
      failing.close();
    } finally {
      fetcher.close();
    }
  });
});

describe("the Wasmer intercept bridge, driven directly", () => {
  it("a guest cannot grow the host's memory: a full socket takes no more", async () => {
    const intercepts = new InterceptTable();
    intercepts.set({
      kind: "http",
      addr: "10.0.0.1",
      fetcher: { fetch: () => new Promise(() => {}) },
    });
    const bridge = new InterceptBridge({ intercepts });
    bridge.setWakeCallback(() => true);
    const { id } = await bridge.connectTcp("0.0.0.0:0", "10.0.0.1:80");
    let accepted = bridge.socketWrite(
      id,
      new TextEncoder().encode("POST / HTTP/1.1\r\nContent-Length: 999999999\r\n\r\n"),
    );
    const mb = new Uint8Array(1024 * 1024);
    for (let i = 0; i < 64; i++) {
      accepted += bridge.socketWrite(id, mb);
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(accepted).toBeLessThan(4 * 1024 * 1024);
    expect(bridge.socketWritable(id)).toBe(-1);
    bridge.close();
  });

  it("a name that is no hostname resolves nowhere, even under a catch-all", async () => {
    const intercepts = new InterceptTable();
    intercepts.set({ kind: "http", addr: "*", fetcher: f("all") });
    const bridge = new InterceptBridge({ intercepts });
    expect(await bridge.resolve("good.com")).toHaveLength(1);
    for (const odd of ["good.com/", "good.com#", "x@good.com", "a b", ""])
      await expect(bridge.resolve(odd), odd).rejects.toThrow(/ENOTFOUND/);
    bridge.close();
  });
});

describe("serveHttp1 on a large body", () => {
  it("reads 16 MiB sent in 16 KiB pieces in linear time", async () => {
    let got = 0;
    const c = connect(async (req) => {
      got = (await req.arrayBuffer()).byteLength;
      return new Response("ok");
    });
    const out = c.read();
    const size = 16 * 1024 * 1024;
    const t0 = performance.now();
    await c.send(`POST / HTTP/1.1\r\nContent-Length: ${size}\r\nConnection: close\r\n\r\n`);
    const piece = "z".repeat(16 * 1024);
    for (let i = 0; i < size / piece.length; i++) await c.send(piece);
    await out;
    expect(got).toBe(size);
    expect(performance.now() - t0).toBeLessThan(10_000);
  });
});
