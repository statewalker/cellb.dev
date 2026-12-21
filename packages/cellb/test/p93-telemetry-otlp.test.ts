/**
 * P93: traces and logs as workerd exports them over OTLP (statewalker/cellb.dev#289).
 *
 * `fixtures/telemetry/workerd-2026-12-17-otlp-json.json` is what the real `workerd serve`
 * (1.20261217.1) POSTed to a collector for `telemetry-probe.js` (GET /hello?x=1, GET /err,
 * POST /alarm); the `.pb` files are its OTLP/protobuf requests for GET /err. CellB runs the same
 * probe and must export the same requests, ids, times and stacks aside.
 * `scripts/record-workerd-telemetry.mjs` records them again with the `workerd` devDependency.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createCellRuntime, DurableObject, memoryObjectStore } from "../src/index.js";
import { nodeSqliteOpener, parseServeArgs, startFleetNode } from "../src/node.js";
import {
  Attributes,
  createTelemetry,
  type ExportRequest,
  encodeJson,
  encodeProtobuf,
  OtlpHttpExporter,
  setUrlTags,
  TelemetryStoreSink,
  telemetryFromEnvironment,
  telemetryRows,
} from "../src/telemetry/index.js";

const fixture = (name: string) => new URL(`./fixtures/telemetry/${name}`, import.meta.url);
const oracle = JSON.parse(readFileSync(fixture("workerd-2026-12-17-otlp-json.json"), "utf8")) as {
  requests: { path: string; contentType: string; body: Json }[];
};

// biome-ignore lint/suspicious/noExplicitAny: OTLP/JSON trees
type Json = any;

// --- the probe, as telemetry-probe.js ----------------------------------------------------

class Counter extends DurableObject {
  increment(by: number) {
    console.log("in DO", { n: by });
    return by + 1;
  }
  async fetch(req: Request) {
    const url = new URL(req.url);
    if (url.pathname === "/alarm") await this.ctx.storage.setAlarm(Date.now() + 50);
    console.warn("do fetch", req.url);
    return new Response("do", { headers: { "content-length": "2" } });
  }
  async alarm(info: { retryCount: number }) {
    console.log("alarm", info.retryCount, 1.5, null, undefined, [1, "a"]);
  }
}

const worker = {
  Counter,
  default: {
    async fetch(request: Request, env: Json) {
      const u = new URL(request.url);
      console.debug("debug line");
      console.info("info", 42, true);
      if (u.pathname === "/err") {
        console.error("boom", new Error("bad thing"));
        throw new Error("uncaught!");
      }
      const c = env.COUNTER.getByName("a");
      if (u.pathname === "/alarm") {
        const r = await c.fetch("http://x/alarm");
        return new Response(await r.text());
      }
      const n = await c.increment(1);
      const r = await c.fetch("http://x/inner");
      return new Response(`n=${n} ${await r.text()}`);
    },
  },
};

const PROBE_HEADERS = { accept: "*/*", "user-agent": "probe/1" };

// --- normalising both sides -----------------------------------------------------------------

const attrs = (list: Json[] | undefined) =>
  Object.fromEntries((list ?? []).map((kv: Json) => [kv.key, kv.value]));

/** The requests with ids named by what they are, times and stacks out; sorted. */
function normalize(requests: { path: string; body: Json }[]): Json[] {
  const spans: Json[] = [];
  for (const r of requests)
    for (const rs of r.body.resourceSpans ?? [])
      for (const ss of rs.scopeSpans) for (const s of ss.spans) spans.push({ s, rs });
  const traceRoot = new Map<string, string>();
  for (const { s } of spans)
    if (!s.parentSpanId)
      traceRoot.set(s.traceId, `${s.name} ${attrs(s.attributes)["url.full"]?.stringValue ?? ""}`);
  const label = new Map<string, string>();
  for (const { s } of spans) {
    const a = attrs(s.attributes);
    label.set(
      s.spanId,
      `${traceRoot.get(s.traceId)}|${a["cloudflare.entrypoint"]?.stringValue ?? "worker"}|${s.name}|${a["cloudflare.invocation.sequence.number"]?.intValue}`,
    );
  }
  const scrub = (list: Json[] | undefined) =>
    (list ?? []).map((kv: Json) => {
      const k = kv.key;
      if (k === "jsrpc.caller_span_id") return { k, v: label.get(kv.value.stringValue) };
      if (k === "cpu_time_ms" || k === "wall_time_ms") return { k, v: "<ms>" };
      if (k === "exception.stacktrace") return { k, v: "<stack>" };
      if (k.endsWith("scheduled_time")) return { k, v: "<time>" };
      if (k === "cloudflare.durable_object.id" || k === "objectId") return { k, v: "<id>" };
      if (k === "cloudflare.log.error_info")
        return {
          k,
          v: kv.value.arrayValue.values.map((x: Json) =>
            x.kvlistValue ? attrsWithout(x.kvlistValue.values, "stack") : x,
          ),
        };
      return { k, v: kv.value };
    });
  const attrsWithout = (list: Json[], key: string) =>
    Object.fromEntries(
      list.filter((kv: Json) => kv.key !== key).map((kv: Json) => [kv.key, kv.value]),
    );
  const out: Json[] = [];
  for (const r of requests) {
    const b = r.body;
    for (const rs of b.resourceSpans ?? []) {
      const items = rs.scopeSpans.flatMap((ss: Json) =>
        ss.spans
          // Storage spans are not exported yet (statewalker/cellb.dev#289, follow-up).
          .filter((s: Json) => !s.name.startsWith("durable_object_storage_"))
          .map((s: Json) => ({
            span: label.get(s.spanId),
            parent: s.parentSpanId ? (label.get(s.parentSpanId) ?? "<caller>") : null,
            name: s.name,
            kind: s.kind,
            attributes: scrub(s.attributes),
            events: (s.events ?? []).map((e: Json) => ({
              name: e.name,
              attributes: scrub(e.attributes),
            })),
            status: s.status ?? null,
            flags: s.flags,
            scope: ss.scope,
          })),
      );
      if (items.length) out.push({ path: r.path, resource: rs.resource, items });
    }
    for (const rl of b.resourceLogs ?? [])
      out.push({
        path: r.path,
        resource: rl.resource,
        items: rl.scopeLogs.flatMap((sl: Json) =>
          sl.logRecords.map((l: Json) => ({
            span: label.get(l.spanId),
            severityNumber: l.severityNumber,
            severityText: l.severityText,
            body: l.body,
            attributes: scrub(l.attributes),
            eventName: l.eventName ?? null,
            flags: l.flags,
            scope: sl.scope,
          })),
        ),
      });
  }
  return out.sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1));
}

// --- running the probe on CellB ----------------------------------------------------------

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()?.();
});

async function runProbe(paths: { method: string; path: string; body?: string }[]) {
  const requests: ExportRequest[] = [];
  const t = createTelemetry({ kind: "off" }, { sink: { export: (r) => requests.push(r) } });
  if (!t) throw new Error("no telemetry");
  closers.push(() => t.close());
  const rt = createCellRuntime({
    worker: worker as Json,
    durableObjects: { COUNTER: { className: "Counter" } },
    openSql: nodeSqliteOpener(),
    scriptName: "otelprobe",
    telemetry: t.telemetry,
    onUnhandledRejection: () => {},
  });
  closers.push(() => rt.close());
  for (const p of paths) {
    const res = await rt.fetch(
      new Request(`http://localhost:8799${p.path}`, {
        method: p.method,
        // as HTTP ingress hands it over: a body comes with its length
        headers: p.body
          ? { ...PROBE_HEADERS, "content-length": String(p.body.length) }
          : PROBE_HEADERS,
        body: p.body,
      }),
    );
    await res.text();
  }
  await new Promise((r) => setTimeout(r, 300)); // the alarm
  return requests;
}

const asOtlpJson = (requests: ExportRequest[]) =>
  requests.map((r) => ({
    path: `/v1/${r.signal}`,
    body: JSON.parse(encodeJson([r])),
  }));

describe("P93 telemetry: OTLP traces and logs as workerd exports them", () => {
  it("exports the probe's requests as workerd 2026-12-17 does", async () => {
    const ours = await runProbe([
      { method: "GET", path: "/hello?x=1" },
      { method: "GET", path: "/err" },
      { method: "POST", path: "/alarm", body: "hi" },
    ]);
    expect(normalize(asOtlpJson(ours))).toEqual(normalize(oracle.requests));
  });

  it("encodes OTLP/protobuf as workerd does (its /err requests, decoded)", async () => {
    const ours = await runProbe([{ method: "GET", path: "/err" }]);
    const workerd = ["workerd-2026-12-17-err-traces.pb", "workerd-2026-12-17-err-logs.pb"].map(
      (f, i) => ({
        path: i ? "/v1/logs" : "/v1/traces",
        body: decodeOtlp(new Uint8Array(readFileSync(fixture(f))), i ? "logs" : "traces"),
      }),
    );
    const decoded = ours.map((r) => ({
      path: `/v1/${r.signal}`,
      body: decodeOtlp(encodeProtobuf([r]), r.signal),
    }));
    expect(normalize(decoded)).toEqual(normalize(workerd));
    // and the protobuf carries what the JSON carries
    expect(decoded.map((d) => d.body)).toEqual(asOtlpJson(ours).map((d) => d.body));
  });

  it("exports nothing without telemetry, and nothing for an unsampled trace", async () => {
    const requests: ExportRequest[] = [];
    const t = createTelemetry(
      { kind: "store", sampleRatio: 0 },
      { store: { put: async () => {} }, sink: { export: (r) => requests.push(r) } },
    );
    closers.push(async () => t?.close());
    const rt = createCellRuntime({
      worker: worker as Json,
      durableObjects: { COUNTER: { className: "Counter" } },
      openSql: nodeSqliteOpener(),
      telemetry: t?.telemetry,
    });
    closers.push(() => rt.close());
    await (await rt.fetch(new Request("http://x/hello"))).text();
    expect(requests).toEqual([]);
  });

  it("a subrequest that rejects still closes its span", async () => {
    const requests: ExportRequest[] = [];
    const t = createTelemetry(
      { kind: "store", sampleRatio: 1 },
      { store: { put: async () => {} }, sink: { export: (r) => requests.push(r) } },
    );
    closers.push(async () => t?.close());
    class Thrower extends DurableObject {
      fail(): never {
        throw new Error("rpc failed");
      }
    }
    const rt = createCellRuntime({
      worker: {
        Thrower,
        default: {
          async fetch(_req: Request, env: Json) {
            try {
              await env.T.getByName("a").fail();
            } catch {}
            return new Response("ok");
          },
        },
      } as Json,
      durableObjects: { T: { className: "Thrower" } },
      openSql: nodeSqliteOpener(),
      telemetry: t?.telemetry,
    });
    closers.push(() => rt.close());
    await (await rt.fetch(new Request("http://x/"))).text();
    await t?.flush();
    const spans = requests.flatMap((r) => (r.signal === "traces" ? r.spans : []));
    const failed = spans.filter((s) => s.name === "jsRpcCall" && !!s.parentSpanId);
    expect(spans.map((s) => s.name)).toContain("durable_object_subrequest");
    expect(failed.map((s) => s.status?.code)).toContain(2); // STATUS_CODE_ERROR
  });

  it("an uncaught exception's attributes leave out what is empty, as workerd 2026-12-17", async () => {
    // What workerd serve 1.20261217.1 exported for each thrown value: the exception event's
    // attributes (stacks aside) and the log record's body.
    const thrown: Record<string, [() => unknown, Record<string, string>]> = {
      empty: [() => new Error(""), { "exception.type": "Error" }],
      str: [() => "", { "exception.type": "Error" }],
      s: [() => "plain string", { "exception.type": "Error", "exception.message": "plain string" }],
      num: [() => 42, { "exception.type": "Error", "exception.message": "42" }],
      obj: [() => ({ code: 1 }), { "exception.type": "Error", "exception.message": "#<Object>" }],
      named: [
        () => ({ name: "N", message: "m" }),
        { "exception.type": "N", "exception.message": "m" },
      ],
      nul: [() => null, { "exception.type": "Error", "exception.message": "null" }],
      typeerr: [
        () => new TypeError("bad"),
        { "exception.type": "TypeError", "exception.message": "bad" },
      ],
    };
    const requests: ExportRequest[] = [];
    const t = createTelemetry({ kind: "off" }, { sink: { export: (r) => requests.push(r) } });
    closers.push(async () => t?.close());
    const rt = createCellRuntime({
      worker: {
        default: {
          fetch(req: Request) {
            throw thrown[new URL(req.url).pathname.slice(1)][0]();
          },
        },
      } as Json,
      telemetry: t?.telemetry,
      openSql: nodeSqliteOpener(),
      onUnhandledRejection: () => {},
    });
    closers.push(() => rt.close());
    for (const [name, [, expected]] of Object.entries(thrown)) {
      requests.length = 0;
      await (await rt.fetch(new Request(`http://x/${name}`))).text();
      const spans = requests.flatMap((r) => (r.signal === "traces" ? r.spans : []));
      const logs = requests.flatMap((r) => (r.signal === "logs" ? r.records : []));
      const shown = (list: [string, unknown][]) =>
        Object.fromEntries(
          list
            .filter(([k]) => k.startsWith("exception.") && k !== "exception.stacktrace")
            .map(([k, v]) => [k, (v as { string: string }).string]),
        );
      expect([name, shown(spans[0].events[0].attributes)]).toEqual([name, expected]);
      const log = logs.find((l) => l.eventName === "exception");
      expect([name, shown(log?.attributes ?? []), log?.body]).toEqual([
        name,
        expected,
        { string: expected["exception.message"] ?? "" },
      ]);
    }
  });

  it("sets a URL's parts where it tags the URL, as workerd's setUrlTags", () => {
    const keys = (url: string) => Object.fromEntries(setUrlTags(new Attributes(), url).list);
    expect(keys("https://u:p@example.com:8443/a/b?q=1#f")).toEqual({
      "url.full": { string: "https://u:p@example.com:8443/a/b?q=1#f" },
      "url.scheme": { string: "https" },
      "server.address": { string: "example.com" },
      "server.port": { int: 8443 },
      "url.path": { string: "/a/b" },
      "url.query": { string: "q=1" },
    });
    // the scheme's own port and an empty query are left out; a relative URL is url.full only
    expect(Object.keys(keys("http://x:80/?"))).toEqual([
      "url.full",
      "url.scheme",
      "server.address",
      "url.path",
    ]);
    expect(keys("/inner")).toEqual({ "url.full": { string: "/inner" } });
  });

  it("sends OTLP/HTTP batches to <endpoint>/v1/<signal> with the configured headers", async () => {
    const posts: { url: string; headers: Headers; body: Uint8Array }[] = [];
    const exporter = new OtlpHttpExporter({
      endpoint: "http://collector:4318/base/",
      headers: [["x-key", "abc"]],
      json: true,
      fetch: (async (url: string, init: RequestInit) => {
        posts.push({
          url,
          headers: new Headers(init.headers),
          body: new Uint8Array(init.body as Uint8Array),
        });
        return new Response("{}");
      }) as Json,
      maxConcurrent: 1,
    });
    const ours = await runProbe([{ method: "GET", path: "/hello?x=1" }]);
    for (const r of ours) exporter.export(r);
    await exporter.flush();
    // one POST in flight at a time: the requests queued behind it leave combined, by signal
    expect(posts.map((p) => p.url)).toEqual([
      "http://collector:4318/base/v1/traces",
      "http://collector:4318/base/v1/logs",
      "http://collector:4318/base/v1/traces",
    ]);
    for (const p of posts) {
      expect(p.headers.get("x-key")).toBe("abc");
      expect(p.headers.get("content-type")).toBe("application/json");
    }
    const combined = JSON.parse(new TextDecoder().decode(posts[2].body));
    expect(combined.resourceSpans.length).toBe(
      ours.filter((r) => r.signal === "traces").length - 1,
    );
  });

  it("WORKERD_OTEL=1: gzipped NDJSON rows by hour, as workerd's telemetry Worker writes", async () => {
    const files = new Map<string, Uint8Array>();
    const sink = new TelemetryStoreSink({ put: async (k, b) => void files.set(k, b) });
    const ours = await runProbe([{ method: "GET", path: "/hello?x=1" }]);
    for (const r of ours) sink.export(r);
    await sink.flush();
    const keys = [...files.keys()];
    expect(keys.length).toBe(ours.length);
    for (const k of keys)
      expect(k).toMatch(/^(traces|logs)\/\d{4}\/\d{2}\/\d{2}\/\d{2}\/\d+-[0-9a-f]{8}\.ndjson\.gz$/);
    const rows = keys
      .filter((k) => k.startsWith("logs/"))
      .flatMap((k) =>
        gunzipSync(files.get(k) as Uint8Array)
          .toString()
          .trim()
          .split("\n"),
      )
      .map((l) => JSON.parse(l));
    // the columns of telemetry.js's logs rows (schema v0-unstable)
    expect(Object.keys(rows[0])).toEqual([
      "service",
      "node",
      "trace_id",
      "span_id",
      "time_unix_us",
      "severity_number",
      "severity_text",
      "body",
      "durable_object_id",
      "attributes",
    ]);
    expect(rows.map((r) => [r.severity_text, r.body]).sort()).toEqual(
      [
        ["DEBUG", "debug line"],
        ["INFO", "info 42 true"],
        ["INFO", 'in DO {"n":1}'],
        ["WARN", "do fetch http://x/inner"],
      ].sort(),
    );
    const spanRows = ours.filter((r) => r.signal === "traces").flatMap(telemetryRows);
    expect(Object.keys(spanRows[0])).toEqual([
      "service",
      "node",
      "trace_id",
      "span_id",
      "parent_span_id",
      "name",
      "kind",
      "start_unix_us",
      "duration_us",
      "ok",
      "error",
      "durable_object_id",
      "url",
      "http_status",
      "attributes",
    ]);
  });

  it("reads the environment as workerd serve does", () => {
    expect(telemetryFromEnvironment({})).toEqual({ kind: "off" });
    expect(
      telemetryFromEnvironment({
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318/base/",
        OTEL_EXPORTER_OTLP_HEADERS: "x-key=a%20b, other = c",
        OTEL_TRACES_SAMPLER_ARG: "0.25",
      }),
    ).toEqual({
      kind: "collector",
      collector: {
        url: "http://127.0.0.1:4318/base",
        headers: [
          ["x-key", "a b"],
          ["other", "c"],
        ],
        json: false,
      },
      sampleRatio: 0.25,
    });
    expect(telemetryFromEnvironment({ WORKERD_OTEL: "1" })).toEqual({
      kind: "store",
      sampleRatio: 1,
    });
    const err = (env: Record<string, string>, experimental = true) => {
      try {
        telemetryFromEnvironment(env, experimental);
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(err({ WORKERD_OTEL: "yes" })).toBe(
      "WORKERD_OTEL=yes: expected 0 or 1. For a collector, set OTEL_EXPORTER_OTLP_ENDPOINT instead.",
    );
    expect(err({ WORKERD_OTEL: "1", OTEL_EXPORTER_OTLP_ENDPOINT: "http://c" })).toBe(
      "Set only one of WORKERD_OTEL and OTEL_EXPORTER_OTLP_ENDPOINT.",
    );
    expect(err({ WORKERD_OTEL: "1" }, false)).toBe("WORKERD_OTEL=1 requires --experimental.");
    expect(err({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://c/?q" })).toBe(
      "OTEL_EXPORTER_OTLP_ENDPOINT=http://c/?q: expected an http(s) URL with no query or fragment",
    );
    expect(
      err({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://c", OTEL_EXPORTER_OTLP_PROTOCOL: "grpc" }),
    ).toBe("OTEL_EXPORTER_OTLP_PROTOCOL=grpc: expected http/protobuf or http/json");
    expect(err({ OTEL_TRACES_SAMPLER_ARG: "2" })).toBe(
      "OTEL_TRACES_SAMPLER_ARG=2: expected a ratio from 0 to 1",
    );
  });
});

// --- a small OTLP/protobuf decoder, to OTLP/JSON's shape --------------------------------------

type Field = [name: string, kind: string, repeated?: boolean];
const SCHEMA: Record<string, Record<number, Field>> = {
  TracesRequest: { 1: ["resourceSpans", "ResourceSpans", true] },
  LogsRequest: { 1: ["resourceLogs", "ResourceLogs", true] },
  ResourceSpans: { 1: ["resource", "Resource"], 2: ["scopeSpans", "ScopeSpans", true] },
  ResourceLogs: { 1: ["resource", "Resource"], 2: ["scopeLogs", "ScopeLogs", true] },
  Resource: { 1: ["attributes", "KeyValue", true] },
  ScopeSpans: { 1: ["scope", "Scope"], 2: ["spans", "Span", true] },
  ScopeLogs: { 1: ["scope", "Scope"], 2: ["logRecords", "LogRecord", true] },
  Scope: { 1: ["name", "string"] },
  Span: {
    1: ["traceId", "hex"],
    2: ["spanId", "hex"],
    4: ["parentSpanId", "hex"],
    5: ["name", "string"],
    6: ["kind", "uint"],
    7: ["startTimeUnixNano", "fixed64"],
    8: ["endTimeUnixNano", "fixed64"],
    9: ["attributes", "KeyValue", true],
    11: ["events", "Event", true],
    15: ["status", "Status"],
    16: ["flags", "fixed32"],
  },
  Event: {
    1: ["timeUnixNano", "fixed64"],
    2: ["name", "string"],
    3: ["attributes", "KeyValue", true],
  },
  Status: { 2: ["message", "string"], 3: ["code", "uint"] },
  LogRecord: {
    1: ["timeUnixNano", "fixed64"],
    2: ["severityNumber", "uint"],
    3: ["severityText", "string"],
    5: ["body", "AnyValue"],
    6: ["attributes", "KeyValue", true],
    8: ["flags", "fixed32"],
    9: ["traceId", "hex"],
    10: ["spanId", "hex"],
    11: ["observedTimeUnixNano", "fixed64"],
    12: ["eventName", "string"],
  },
  KeyValue: { 1: ["key", "string"], 2: ["value", "AnyValue"] },
  AnyValue: {
    1: ["stringValue", "string"],
    2: ["boolValue", "bool"],
    3: ["intValue", "int64"],
    4: ["doubleValue", "double"],
    5: ["arrayValue", "ArrayValue"],
    6: ["kvlistValue", "KvList"],
  },
  ArrayValue: { 1: ["values", "AnyValue", true] },
  KvList: { 1: ["values", "KeyValue", true] },
};

function decodeOtlp(bytes: Uint8Array, signal: string): Json {
  return decodeMessage(bytes, signal === "logs" ? "LogsRequest" : "TracesRequest");
}

function decodeMessage(bytes: Uint8Array, type: string): Json {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: Json = {};
  let at = 0;
  const varint = () => {
    let v = 0n;
    let shift = 0n;
    for (;;) {
      const b = bytes[at++];
      v |= BigInt(b & 0x7f) << shift;
      if (b < 0x80) return v;
      shift += 7n;
    }
  };
  while (at < bytes.length) {
    const key = Number(varint());
    const field = SCHEMA[type][key >> 3];
    const wire = key & 7;
    let value: Json;
    if (wire === 0) value = varint();
    else if (wire === 1) {
      value = field?.[1] === "double" ? view.getFloat64(at, true) : view.getBigUint64(at, true);
      at += 8;
    } else if (wire === 5) {
      value = view.getUint32(at, true);
      at += 4;
    } else {
      const n = Number(varint());
      value = bytes.subarray(at, at + n);
      at += n;
    }
    if (!field) continue;
    const [name, kind, repeated] = field;
    let v: Json;
    if (kind === "string") v = new TextDecoder().decode(value);
    else if (kind === "hex") v = Buffer.from(value).toString("hex");
    else if (kind === "uint") v = Number(value);
    else if (kind === "bool") v = value !== 0n;
    else if (kind === "int64") v = String(BigInt.asIntN(64, value));
    else if (kind === "fixed64") v = String(value);
    else if (kind === "fixed32" || kind === "double") v = value;
    else v = decodeMessage(value, kind);
    if (repeated) {
      out[name] ??= [];
      out[name].push(v);
    } else out[name] = v;
  }
  // OTLP/JSON spells an empty AnyValue `{}`, an empty array `{"values":[]}`.
  if ((type === "ArrayValue" || type === "KvList") && !out.values) out.values = [];
  return out;
}

describe("P93 telemetry in cellb serve", () => {
  it("WORKERD_OTEL=1 writes into the cluster bucket's services/telemetry/", async () => {
    const env = {
      WORKERD_CLUSTER_BUCKET: "s3://b/app",
      WORKERD_CLUSTER_KEY: "k".repeat(64),
      WORKERD_OTEL: "1",
    };
    expect(parseServeArgs(["--format", "workerd"], env).telemetry).toEqual({
      kind: "store",
      sampleRatio: 1,
    });
    expect(
      parseServeArgs(["--format", "workerd"], { ...env, WORKERD_OTEL: "" }).telemetry,
    ).toBeUndefined();
    expect(() => parseServeArgs(["--format", "workerd"], { ...env, WORKERD_OTEL: "2" })).toThrow(
      /WORKERD_OTEL=2: expected 0 or 1/,
    );

    const dir = mkdtempSync(join(tmpdir(), "p93-serve-"));
    writeFileSync(
      join(dir, "index.js"),
      `export default { fetch(r) { console.log("served", new URL(r.url).pathname); return new Response("ok"); } };`,
    );
    writeFileSync(
      join(dir, "wrangler.json"),
      JSON.stringify({ name: "p93", main: "index.js", compatibility_date: "2026-12-01" }),
    );
    const store = memoryObjectStore();
    const node = await startFleetNode({
      dir,
      store,
      format: "workerd",
      clusterKey: env.WORKERD_CLUSTER_KEY,
      node: "a".repeat(32),
      listen: "127.0.0.1:0",
      telemetry: { kind: "store", sampleRatio: 1 },
    });
    try {
      expect(await (await fetch(`${node.url}/hi`)).text()).toBe("ok");
    } finally {
      await node.close();
    }
    const keys = await store.list("services/telemetry/");
    const rows = async (signal: string) => {
      const out: Json[] = [];
      for (const key of keys.filter((k) => k.startsWith(`services/telemetry/${signal}/`))) {
        expect(key).toMatch(
          /^services\/telemetry\/(traces|logs)\/\d{4}\/\d\d\/\d\d\/\d\d\/\d+-[0-9a-f]{8}\.ndjson\.gz$/,
        );
        const bytes = (await store.get(key))?.body as Uint8Array;
        for (const line of gunzipSync(bytes).toString("utf8").split("\n").filter(Boolean))
          out.push(JSON.parse(line));
      }
      return out;
    };
    const spans = await rows("traces");
    expect(spans).toEqual([
      expect.objectContaining({
        service: "p93",
        node: "a".repeat(32),
        name: "GET",
        http_status: 200,
      }),
    ]);
    const logs = await rows("logs");
    expect(logs).toEqual([
      expect.objectContaining({
        service: "p93",
        node: "a".repeat(32),
        trace_id: spans[0].trace_id,
      }),
    ]);
    expect(JSON.stringify(logs[0])).toContain("/hi");
  });
});
