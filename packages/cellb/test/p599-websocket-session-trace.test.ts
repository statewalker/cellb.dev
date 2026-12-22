import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { memoryObjectStore } from "../src/index.js";
import { startFleetNode } from "../src/node.js";
import { telemetryFromEnvironment } from "../src/telemetry/index.js";

// statewalker/cellb.dev#599: a request answered with a WebSocket is not over when its handler
// returns. workerd 1.20261217.1 (`workerd serve`, OTLP/JSON to a collector) couples the Worker's
// end with the client's connection (api/web-socket.c++, `couple`), and the request lasts until
// that session ends: `ok` once it closed, `exception` when a listener of the Worker's own end
// failed it (its exception the pipe's "Network connection lost.", logged as the request's
// uncaught exception), `responseStreamDisconnected` when the client went away, or when the end
// another request accepted (an object's, answered through a stub) failed. A WebSocket answer
// records no `http.response.status_code`, in the root span and in a subrequest's `fetch` span
// (worker-entrypoint.c++ records the status of `send()` alone; http.c++ tags none for a request
// asking for a WebSocket).
const WORKER = `
import { DurableObject } from "cloudflare:workers";
function answer(ctx) {
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  if (ctx) ctx.waitUntil(new Promise((r) => setTimeout(r, 300)));
  server.addEventListener("message", (e) => {
    if (e.data === "boom") throw new Error("boom in server listener");
    if (e.data === "server-close") return server.close(1000, "server");
    server.send("echo " + e.data);
  });
  return new Response(null, { status: 101, webSocket: client });
}
export class Obj extends DurableObject {
  fetch() { return answer(); }
}
export default {
  async fetch(req, env, ctx) {
    if (new URL(req.url).pathname === "/do") return env.OBJ.getByName("x").fetch(req);
    return answer(ctx);
  },
};
`;

interface SpanSeen {
  name: string;
  entrypoint?: string;
  outcome?: string;
  status?: string;
  errorType?: string;
  spanStatus: number | null;
  events: string[];
}

/** What workerd serve exported for each session: its spans by trace, and its error logs. */
const WORKERD: Record<string, { spans: SpanSeen[]; logs: string[] }> = {
  "/server?boom": {
    spans: [
      {
        name: "GET",
        outcome: "exception",
        errorType: "exception",
        spanStatus: 2,
        events: ["exception Error: Network connection lost."],
      },
    ],
    logs: ["error exception Network connection lost."],
  },
  "/server?close": {
    spans: [{ name: "GET", outcome: "ok", spanStatus: null, events: [] }],
    logs: [],
  },
  "/server?terminate": {
    spans: [
      {
        name: "GET",
        outcome: "responseStreamDisconnected",
        errorType: "responseStreamDisconnected",
        spanStatus: 2,
        events: [],
      },
    ],
    logs: [],
  },
  "/server?server-close": {
    spans: [{ name: "GET", outcome: "ok", spanStatus: null, events: [] }],
    logs: [],
  },
  "/do?boom": {
    spans: [
      {
        name: "GET",
        outcome: "responseStreamDisconnected",
        errorType: "responseStreamDisconnected",
        spanStatus: 2,
        events: [],
      },
      { name: "durable_object_subrequest", spanStatus: null, events: [] },
      { name: "fetch", spanStatus: null, events: [] },
      {
        name: "GET",
        entrypoint: "Obj",
        outcome: "exception",
        errorType: "exception",
        spanStatus: 2,
        events: ["exception Error: Network connection lost."],
      },
    ],
    logs: ["error exception Network connection lost."],
  },
  "/do?close": {
    spans: [
      { name: "GET", outcome: "ok", spanStatus: null, events: [] },
      { name: "durable_object_subrequest", spanStatus: null, events: [] },
      { name: "fetch", spanStatus: null, events: [] },
      { name: "GET", entrypoint: "Obj", outcome: "ok", spanStatus: null, events: [] },
    ],
    logs: [],
  },
};

// biome-ignore lint/suspicious/noExplicitAny: OTLP/JSON trees
type Json = any;
const received: { path: string; body: Json }[] = [];
let collector: Server;
let dir: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "cellb-ws-trace-"));
  writeFileSync(join(dir, "index.js"), WORKER);
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "p",
      main: "index.js",
      compatibility_date: "2026-12-17",
      durable_objects: { bindings: [{ name: "OBJ", class_name: "Obj" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Obj"] }],
    }),
  );
  collector = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received.push({ path: req.url ?? "", body: JSON.parse(Buffer.concat(chunks).toString()) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((r) => collector.listen(0, "127.0.0.1", () => r()));
});
afterAll(() => {
  collector.close();
  rmSync(dir, { recursive: true, force: true });
});

const attr = (s: Json, key: string): string | undefined => {
  const v = s.attributes?.find((a: Json) => a.key === key)?.value;
  return v === undefined ? undefined : String(Object.values(v)[0]);
};

/** The spans and error logs of the trace whose root span is `GET <url>` of the Worker. */
function seen(url: string): { spans: SpanSeen[]; logs: string[] } {
  const spans: Json[] = [];
  const logs: Json[] = [];
  for (const r of received) {
    for (const rs of r.body.resourceSpans ?? [])
      for (const ss of rs.scopeSpans) spans.push(...ss.spans);
    for (const rl of r.body.resourceLogs ?? [])
      for (const sl of rl.scopeLogs) logs.push(...sl.logRecords);
  }
  const root = spans.find(
    (s) => !s.parentSpanId && attr(s, "url.full") === url && !attr(s, "cloudflare.entrypoint"),
  );
  if (!root) return { spans: [], logs: [] };
  // The object's trace continues the Worker's: one trace id for both.
  const trace = spans.filter((s) => s.traceId === root.traceId);
  return {
    spans: trace
      .map(
        (s): SpanSeen => ({
          name: s.name,
          ...(attr(s, "cloudflare.entrypoint")
            ? { entrypoint: attr(s, "cloudflare.entrypoint") }
            : {}),
          ...(attr(s, "cloudflare.outcome") ? { outcome: attr(s, "cloudflare.outcome") } : {}),
          ...(attr(s, "http.response.status_code")
            ? { status: attr(s, "http.response.status_code") }
            : {}),
          ...(attr(s, "error.type") ? { errorType: attr(s, "error.type") } : {}),
          spanStatus: s.status?.code ?? null,
          events: (s.events ?? []).map(
            (e: Json) => `${e.name} ${attr(e, "exception.type")}: ${attr(e, "exception.message")}`,
          ),
        }),
      )
      .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)),
    logs: logs
      .filter((l) => l.traceId === root.traceId && l.severityText === "error")
      .map((l) => `${l.severityText} ${l.eventName} ${l.body.stringValue}`),
  };
}

describe("P599 a request answered with a WebSocket lasts, and fails, as on workerd", () => {
  it("its trace ends with the session, as workerd serve's", async () => {
    const telemetry = telemetryFromEnvironment({
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${(collector.address() as { port: number }).port}`,
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
    });
    const node = await startFleetNode({
      dir,
      store: memoryObjectStore(),
      node: "a",
      listen: "127.0.0.1:0",
      format: "celld",
      telemetry,
    });
    try {
      for (const target of Object.keys(WORKERD)) {
        const how = target.slice(target.indexOf("?") + 1);
        await new Promise<void>((resolve) => {
          const c = new WebSocket(`${node.url.replace("http", "ws")}${target}`);
          c.on("open", () => {
            c.send("hi");
            setTimeout(() => {
              if (how === "boom" || how === "server-close") c.send(how);
              else if (how === "close") c.close(1000, "bye");
              else c.terminate();
            }, 100);
          });
          c.on("close", () => setTimeout(resolve, 300));
          c.on("error", () => {});
        });
      }
      // The waitUntil of the Worker's sessions (300 ms), then the exporter's batch.
      await new Promise((r) => setTimeout(r, 1500));
    } finally {
      await node.close();
    }
    for (const [target, expected] of Object.entries(WORKERD))
      expect({ target, ...seen(`${node.url}${target}`) }).toEqual({
        target,
        spans: [...expected.spans].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)),
        logs: expected.logs,
      });
  }, 30_000);
});
