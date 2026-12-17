// Outbound intercepts on Lifo containers (Node): the engine runs in a worker of its own, so every
// fetcher here is reached across a MessagePort. Lifo's guests reach the network through their
// realm's fetch, which sees URLs: HTTP and HTTPS intercepts alike, with no TLS to terminate. Lifo is
// NOT a security boundary (src/lifo-engine.ts): these tests show the guard's routing, not a fence
// against hostile code. Some cases need the npm registry (egress allowed).
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { type Container, createContainer } from "../src/container.ts";
import { connectEngine } from "../src/rpc.ts";

const workers: Worker[] = [];
afterEach(async () => {
  await Promise.all(workers.splice(0).map((w) => w.terminate()));
});

function lifoEngine(egress?: "host") {
  const w = new Worker(new URL("./fixtures/isolated-lifo-worker.ts", import.meta.url), {
    workerData: { egress },
  });
  workers.push(w);
  const engine = new MessageChannel();
  const files = new MessageChannel();
  w.postMessage({ engine: engine.port2, files: files.port2 }, [engine.port2, files.port2] as never);
  return connectEngine(engine.port1);
}

function echo(name: string) {
  const seen: string[] = [];
  return {
    seen,
    async fetch(req: Request) {
      seen.push(req.url);
      const body = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
      return Response.json(
        { url: req.url, method: req.method, probe: req.headers.get("x-probe"), body },
        { headers: { "x-from": name } },
      );
    },
  };
}

const node = (c: Container, script: string) =>
  c.exec(["node", "-e", script]).then((r) => (r.stdout.trim() || r.stderr.trim()) as string);
const call = (url: string, method = "GET", body?: string) =>
  `fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)}, headers: { "x-probe": "yes" }${
    body === undefined ? "" : `, body: ${JSON.stringify(body)}`
  } }).then(async (r) => console.log(r.status, r.headers.get("x-from"), await r.text()), (e) => console.log("ERR", e.message))`;

describe("Lifo: outbound intercepts", () => {
  it("an intercepted request reaches its fetcher intact; other hosts and names fail", async () => {
    const c = createContainer(lifoEngine(), { packages: [] });
    const api = echo("api");
    await c.interceptOutboundHttp("api.example.com", api);
    await c.start();
    try {
      const out = await node(c, call("http://api.example.com/v1?q=1", "POST", "hello"));
      expect(out).toMatch(/^200 api /);
      expect(JSON.parse(out.replace(/^200 api /, ""))).toEqual({
        url: "http://api.example.com/v1?q=1",
        method: "POST",
        probe: "yes",
        body: "hello",
      });
      expect(await node(c, call("http://example.org/"))).toMatch(/^ERR .*no egress/);
      const dns = await node(
        c,
        "require('dns').lookup('example.org', (e, a) => console.log(e ? 'ERR ' + e.message : a))",
      );
      expect(dns).toMatch(/^ERR/);
    } finally {
      await c.destroy();
    }
  });

  it("interceptOutboundHttps takes HTTPS by host; interceptAllOutboundHttp takes all HTTP", async () => {
    const c = createContainer(lifoEngine(), { packages: [] });
    await c.interceptOutboundHttps("secure.test", echo("tls"));
    await c.interceptAllOutboundHttp(echo("all"));
    await c.start();
    try {
      expect(await node(c, call("https://secure.test/a"))).toMatch(/^200 tls /);
      expect(await node(c, call("http://anything.test/"))).toMatch(/^200 all /);
      // HTTPS to a host no HTTPS intercept names: no egress
      expect(await node(c, call("https://other.test/"))).toMatch(/^ERR .*no egress/);
    } finally {
      await c.destroy();
    }
  });

  it("an intercept added while running applies, and registering it again replaces it", async () => {
    const c = createContainer(lifoEngine(), { packages: [] });
    await c.start();
    try {
      expect(await node(c, call("http://late.test/"))).toMatch(/^ERR/);
      await c.interceptOutboundHttp("late.test", echo("one"));
      expect(await node(c, call("http://late.test/"))).toMatch(/^200 one /);
      await c.interceptOutboundHttp("late.test", echo("two"));
      expect(await node(c, call("http://late.test/"))).toMatch(/^200 two /);
    } finally {
      await c.destroy();
    }
  });

  it("the response body streams across the port", async () => {
    const c = createContainer(lifoEngine(), { packages: [] });
    await c.interceptOutboundHttp("stream.test", {
      async fetch() {
        const enc = new TextEncoder();
        return new Response(
          new ReadableStream({
            async start(ctl) {
              ctl.enqueue(enc.encode("first;"));
              await new Promise((r) => setTimeout(r, 50));
              ctl.enqueue(enc.encode("second"));
              ctl.close();
            },
          }),
        );
      },
    });
    await c.start();
    try {
      const script = `fetch("http://stream.test/").then(async (r) => { const rd = r.body.getReader(); const parts = []; for (;;) { const { value, done } = await rd.read(); if (done) break; parts.push(new TextDecoder().decode(value)); } console.log(parts.join("|")); })`;
      expect(await node(c, script)).toBe("first;|second");
    } finally {
      await c.destroy();
    }
  });

  it("with egress 'host' and enableInternet, unmatched traffic reaches the network", async () => {
    const c = createContainer(lifoEngine("host"), { packages: [] });
    await c.interceptOutboundHttps("api.example.com", echo("api"));
    await c.start({ enableInternet: true });
    try {
      expect(await node(c, call("https://api.example.com/"))).toMatch(/^200 api /);
      const real = await node(
        c,
        "fetch('https://registry.npmjs.org/ms').then((r) => r.json()).then((j) => console.log(j.name), (e) => console.log('ERR', e.message))",
      );
      expect(real).toBe("ms");
    } finally {
      await c.destroy();
    }
  });
});
