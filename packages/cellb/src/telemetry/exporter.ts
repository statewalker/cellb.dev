/**
 * Where export requests go: an OTLP/HTTP collector (workerd's `OtlpExportQueue`), or the store
 * of the telemetry Worker `WORKERD_OTEL=1` adds (`/workerd/telemetry.js`).
 */
import {
  type AnyValue,
  type ExportRequest,
  encodeJson,
  encodeProtobuf,
  type KeyValue,
} from "./otlp.js";
import type { TelemetrySink } from "./tracer.js";

export interface OtlpHttpOptions {
  /** `OTEL_EXPORTER_OTLP_ENDPOINT`: requests go to `<endpoint>/v1/traces` and `/v1/logs`. */
  endpoint: string;
  /** `OTEL_EXPORTER_OTLP_HEADERS`. */
  headers?: [string, string][];
  /** `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`; protobuf otherwise. */
  json?: boolean;
  fetch?: typeof fetch;
  /** Concurrent POSTs (16), queued requests (4096), batch bytes (1 MiB), timeout (10 s). */
  maxConcurrent?: number;
  maxQueued?: number;
  maxBatchBytes?: number;
  timeoutMs?: number;
  /** A request dropped: the queue was full, or its POST failed (no retries, as workerd). */
  onDrop?: (reason: string) => void;
}

interface Queued {
  request: ExportRequest;
  size: number;
}

/**
 * OTLP/HTTP, as workerd sends it: one POST per batch, up to 16 at once; requests queue (up to
 * 4096) while 16 are in flight and leave combined, up to 1 MiB per POST, by signal. A full
 * queue or a failed POST drops the requests; there are no retries.
 */
export class OtlpHttpExporter implements TelemetrySink {
  readonly #opts: Required<Omit<OtlpHttpOptions, "headers" | "json" | "onDrop">> & OtlpHttpOptions;
  readonly #queue: Queued[] = [];
  #inFlight = 0;
  readonly #idle = new Set<() => void>();

  constructor(opts: OtlpHttpOptions) {
    this.#opts = {
      fetch: globalThis.fetch.bind(globalThis),
      maxConcurrent: 16,
      maxQueued: 4096,
      maxBatchBytes: 1 << 20,
      timeoutMs: 10_000,
      ...opts,
      endpoint: opts.endpoint.replace(/\/+$/, ""),
    };
  }

  export(request: ExportRequest): void {
    if (this.#queue.length >= this.#opts.maxQueued) {
      this.#opts.onDrop?.("queue full");
      return;
    }
    this.#queue.push({ request, size: this.#encode([request]).byteLength });
    this.#pump();
  }

  /** Resolves once nothing is queued or in flight. */
  flush(): Promise<void> {
    if (!this.#queue.length && !this.#inFlight) return Promise.resolve();
    return new Promise((resolve) => this.#idle.add(resolve));
  }

  #encode(requests: ExportRequest[]): Uint8Array {
    return this.#opts.json
      ? new TextEncoder().encode(encodeJson(requests))
      : encodeProtobuf(requests);
  }

  #pump() {
    while (this.#inFlight < this.#opts.maxConcurrent && this.#queue.length) {
      // The first request and the queued ones of its signal after it, up to the batch size.
      // biome-ignore lint/style/noNonNullAssertion: the queue is not empty
      const first = this.#queue.shift()!;
      const batch = [first.request];
      let size = first.size;
      for (let i = 0; i < this.#queue.length; ) {
        const q = this.#queue[i];
        if (
          q.request.signal === first.request.signal &&
          size + q.size <= this.#opts.maxBatchBytes
        ) {
          batch.push(q.request);
          size += q.size;
          this.#queue.splice(i, 1);
        } else i++;
      }
      this.#inFlight++;
      void this.#post(batch).finally(() => {
        this.#inFlight--;
        this.#pump();
        if (!this.#inFlight && !this.#queue.length) {
          for (const r of this.#idle) r();
          this.#idle.clear();
        }
      });
    }
  }

  async #post(batch: ExportRequest[]): Promise<void> {
    const signal = batch[0].signal;
    const headers = new Headers(this.#opts.headers);
    headers.set("content-type", this.#opts.json ? "application/json" : "application/x-protobuf");
    try {
      const res = await this.#opts.fetch(`${this.#opts.endpoint}/v1/${signal}`, {
        method: "POST",
        headers,
        body: this.#encode(batch) as Uint8Array<ArrayBuffer>,
        signal: AbortSignal.timeout(this.#opts.timeoutMs),
      });
      await res.arrayBuffer().catch(() => undefined); // the response's body, within the timeout
      if (!res.ok) this.#opts.onDrop?.(`HTTP ${res.status}`);
    } catch (e) {
      this.#opts.onDrop?.(String((e as Error)?.message ?? e));
    }
  }
}

// --- WORKERD_OTEL=1: the telemetry Worker's rows -------------------------------------------

/** A store of files by key (a bucket prefix, a directory). */
export interface TelemetryStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
}

function plain(v: AnyValue | undefined): unknown {
  if (v === undefined) return null;
  if ("string" in v) return v.string;
  if ("bool" in v) return v.bool;
  if ("int" in v) return v.int;
  if ("double" in v) return v.double;
  if ("array" in v) return v.array.map(plain);
  return Object.fromEntries(v.kvlist.map(([k, x]) => [k, plain(x)]));
}

const map = (kvs: KeyValue[]): Record<string, unknown> =>
  Object.fromEntries(kvs.map(([k, v]) => [k, plain(v)]));

function take(attrs: Record<string, unknown>, key: string): unknown {
  const v = attrs[key] ?? null;
  delete attrs[key];
  return v;
}

const us = (nanos: bigint) => Number(nanos / 1000n);

/** A console line from a log's body (telemetry.js `line`). */
function line(body: unknown, errors: unknown[]): string {
  const args = Array.isArray(body) ? body : body != null ? [body] : [];
  return args
    .map((arg, i) => {
      const e = errors[i] as { stack?: string; name?: string; message?: string } | null;
      if (e && typeof e === "object") return e.stack ?? `${e.name ?? ""}: ${e.message ?? ""}`;
      return typeof arg === "string" ? arg : JSON.stringify(arg);
    })
    .join(" ");
}

/** The rows of telemetry.js (schema v0-unstable) of one export request. */
export function telemetryRows(request: ExportRequest): Record<string, unknown>[] {
  const resource = map(request.resource);
  const service = take(resource, "service.name") ?? "";
  const node = take(resource, "service.instance.id");
  if (request.signal === "traces")
    return request.spans.map((span) => {
      const attrs = map(span.attributes);
      const ok = span.status?.code !== 2;
      const start = us(span.start);
      return {
        service,
        node,
        trace_id: span.traceId,
        span_id: span.spanId,
        parent_span_id: span.parentSpanId || null,
        name: span.name,
        kind: span.kind,
        start_unix_us: start,
        duration_us: us(span.end) - start,
        ok,
        error: ok ? null : (span.status?.message ?? ""),
        durable_object_id: take(attrs, "cloudflare.durable_object.id"),
        url: take(attrs, "url.full"),
        http_status: take(attrs, "http.response.status_code"),
        attributes: { ...resource, ...attrs },
      };
    });
  return request.records.map((record) => {
    const attrs = map(record.attributes);
    const errors = (take(attrs, "cloudflare.log.error_info") as unknown[] | null) ?? [];
    const n = record.severityNumber;
    return {
      service,
      node,
      trace_id: record.traceId || null,
      span_id: record.spanId || null,
      time_unix_us: us(record.time),
      severity_number: n,
      severity_text: n >= 17 ? "ERROR" : n >= 13 ? "WARN" : n >= 1 && n <= 8 ? "DEBUG" : "INFO",
      body: line(plain(record.body), errors),
      durable_object_id: take(attrs, "cloudflare.durable_object.id"),
      attributes: { ...resource, ...attrs },
    };
  });
}

/** `{traces,logs}/<yyyy>/<mm>/<dd>/<hh>/<unix_ms>-<rand>.ndjson.gz`, by the UTC hour. */
export function telemetryKey(signal: string, now = new Date()): string {
  const hour = now.toISOString().slice(0, 13).replace(/[-T]/g, "/");
  const rand = crypto.getRandomValues(new Uint32Array(1))[0];
  return `${signal}/${hour}/${now.getTime()}-${rand.toString(16).padStart(8, "0")}.ndjson.gz`;
}

/**
 * `WORKERD_OTEL=1`: each export request is one gzipped NDJSON file in `store`, a row per span or
 * log record, as workerd's bundled telemetry Worker writes it. Nothing deletes files.
 */
export class TelemetryStoreSink implements TelemetrySink {
  readonly #store: TelemetryStore;
  readonly #pending = new Set<Promise<void>>();
  readonly #onError?: (e: unknown) => void;

  constructor(store: TelemetryStore, onError?: (e: unknown) => void) {
    this.#store = store;
    this.#onError = onError;
  }

  export(request: ExportRequest): void {
    const rows = telemetryRows(request);
    if (!rows.length) return;
    const text = rows.map((r) => `${JSON.stringify(r)}\n`).join("");
    const p = (async () => {
      const gz = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
      const bytes = new Uint8Array(await new Response(gz).arrayBuffer());
      await this.#store.put(telemetryKey(request.signal), bytes);
    })()
      .catch((e) => this.#onError?.(e))
      .finally(() => this.#pending.delete(p));
    this.#pending.add(p);
  }

  async flush(): Promise<void> {
    while (this.#pending.size) await Promise.all([...this.#pending]);
  }
}
