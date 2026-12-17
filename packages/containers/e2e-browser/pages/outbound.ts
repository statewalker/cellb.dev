// Outbound intercepts in Chromium: a Wasmer container and a Lifo container, each with its engine
// in a Web Worker, their fetchers on the page (reached across MessagePorts).
import { createContainer } from "../../src/container.ts";
import { connectEngine } from "../../src/rpc.ts";

function engineIn(url: URL) {
  const worker = new Worker(url, { type: "module" });
  const engine = new MessageChannel();
  const files = new MessageChannel();
  worker.postMessage({ engine: engine.port2, files: files.port2 }, [engine.port2, files.port2]);
  return { engine: connectEngine(engine.port1), stop: () => worker.terminate() };
}

const echo = (name: string) => ({
  async fetch(req: Request) {
    const body = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
    return Response.json(
      { url: req.url, method: req.method, probe: req.headers.get("x-probe"), body },
      { headers: { "x-from": name } },
    );
  },
});

const CLIENT = `
import sys, urllib.request
url, method = sys.argv[1], sys.argv[2]
data = sys.argv[3].encode() if len(sys.argv) > 3 else None
req = urllib.request.Request(url, data=data, method=method, headers={"X-Probe": "yes"})
try:
    with urllib.request.urlopen(req, timeout=30) as r:
        print(r.status, r.headers.get("x-from", "-"), r.read().decode())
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

Object.assign(window, {
  async __outboundWasmer() {
    const { engine, stop } = engineIn(new URL("./engine-worker.ts", import.meta.url));
    const c = createContainer(engine, {
      packages: ["python/python"],
      files: { "client.py": CLIENT, "resolve.py": RESOLVE },
    });
    try {
      await c.interceptOutboundHttp("api.example.com", echo("api"));
      await c.interceptOutboundHttp("10.9.0.0/16", echo("cidr"));
      await c.start();
      const py = async (...argv: string[]) => {
        const r = await c.exec(["python", ...argv]);
        return r.stdout.trim() || r.stderr.trim();
      };
      const post = await py("/workspace/client.py", "http://api.example.com/v1?q=1", "POST", "hi");
      const cidr = await py("/workspace/client.py", "http://10.9.1.1/", "GET");
      const other = await py("/workspace/client.py", "http://example.org/", "GET");
      const dns = await py("/workspace/resolve.py", "example.org");
      await c.interceptOutboundHttp("late.test", echo("late"));
      const late = await py("/workspace/client.py", "http://late.test/", "GET");
      await c.interceptOutboundHttps("secure.test", echo("tls"));
      const https = await py("/workspace/client.py", "https://secure.test/s?x=1", "POST", "tls");
      return { post, cidr, other, dns, late, https };
    } finally {
      await c.destroy().catch(() => {});
      stop();
    }
  },

  async __outboundLifo() {
    const { engine, stop } = engineIn(new URL("./isolated-lifo-worker.ts", import.meta.url));
    const c = createContainer(engine, { packages: [] });
    const call = (url: string, method = "GET", body?: string) =>
      `fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)}, headers: { "x-probe": "yes" }${
        body === undefined ? "" : `, body: ${JSON.stringify(body)}`
      } }).then(async (r) => console.log(r.status, r.headers.get("x-from"), await r.text()), (e) => console.log("ERR", e.message))`;
    try {
      await c.interceptOutboundHttp("api.example.com", echo("api"));
      await c.interceptOutboundHttps("secure.test", echo("tls"));
      await c.start();
      const node = async (script: string) => {
        const r = await c.exec(["node", "-e", script]);
        return r.stdout.trim() || r.stderr.trim();
      };
      return {
        post: await node(call("http://api.example.com/v1?q=1", "POST", "hi")),
        https: await node(call("https://secure.test/a")),
        other: await node(call("http://example.org/")),
      };
    } finally {
      await c.destroy().catch(() => {});
      stop();
    }
  },
});
