/**
 * Traces and logs of Worker invocations, as workerd builds them for OTLP export (cloudflare/workerd
 * `src/workerd/io/invocation-span.c++`, `src/rust/otlp/buffer.rs`, `logs.rs`, `rules.rs`).
 *
 * An invocation (a Worker's fetch, a Durable Object's fetch, RPC call or alarm, a cron or queue
 * event) is one trace buffer: its root span, the spans it opens (subrequests), and its console
 * logs, all carrying the invocation's trace id. A call to a Durable Object continues the caller's
 * trace: its root span's parent is the caller's subrequest span. When the root span closes, the
 * closed spans go out as one export request, then the logs as another.
 */
import { consoleBody, consoleErrors, type ErrorInfo, errorInfoOf } from "./console-message.js";
import {
  type AnyValue,
  Attributes,
  type ExportRequest,
  type KeyValue,
  type OtlpLogRecord,
  type OtlpSpan,
  Severity,
  SpanKind,
  StatusCode,
} from "./otlp.js";

/** Where finished export requests go (an OTLP/HTTP exporter, the telemetry store, a test). */
export interface TelemetrySink {
  export(request: ExportRequest): void;
}

export interface TelemetryOptions {
  sink: TelemetrySink;
  /** `OTEL_TRACES_SAMPLER_ARG`: the ratio of new traces sampled (1 by default). */
  sampleRatio?: number;
  /** `service.instance.id`: in a cluster, the node's id. */
  instanceId?: string;
  /** Unix time in nanoseconds. */
  now?: () => bigint;
  /** Random bytes, as hex (trace and span ids). */
  randomHex?: (bytes: number) => string;
  /** A number in [0, 1) (sampling). */
  random?: () => number;
}

/** The trace a call continues: its trace id, the caller's span and the trace flags. */
export interface SpanContext {
  traceId: string;
  spanId: string;
  flags: number;
}

export type InvocationEvent =
  | { type: "fetch"; request: Request }
  | { type: "jsrpc"; method: string }
  | { type: "alarm"; scheduledTime: number }
  | { type: "scheduled"; cron: string; scheduledTime: number }
  | { type: "queue"; queueName: string; batchSize: number }
  | { type: "hibernatableWebSocket" };

/**
 * How an invocation that lasts beyond its handler's result ends (a request answered with a
 * WebSocket lasts until the session does): its outcome, and the uncaught exception it reports.
 */
export interface InvocationEnd {
  outcome: string;
  /** Reported as the invocation's exception (an event of the root span and a log record). */
  error?: unknown;
}

export interface InvocationOptions {
  /** `service.name`: the Worker's name. */
  service: string;
  /** `cloudflare.entrypoint`: a Durable Object's class, or a named entrypoint. */
  entrypoint?: string;
  /** `cloudflare.durable_object.id`, as hex. */
  durableObjectId?: string;
  event: InvocationEvent;
  /** The caller's span, for a call that continues its trace. */
  parent?: SpanContext;
}

export type Level = "debug" | "info" | "log" | "warn" | "error";
const SEVERITY: Record<Level, number> = {
  debug: Severity.Debug,
  info: Severity.Info,
  log: Severity.Info,
  warn: Severity.Warn,
  error: Severity.Error,
};

const MAX_OPEN_SPANS = 1024;

// --- the current span, across `await` --------------------------------------------------------

interface Current {
  invocation: Invocation;
  spanId: string;
}

interface Store<T> {
  getStore(): T | undefined;
  run<R>(value: T, fn: () => R): R;
}

function makeStore(): Store<Current> | undefined {
  const hooks = (
    globalThis as { process?: { getBuiltinModule?(id: string): unknown } }
  ).process?.getBuiltinModule?.("node:async_hooks") as
    | { AsyncLocalStorage?: new <T>() => Store<T> }
    | undefined;
  if (hooks?.AsyncLocalStorage) return new hooks.AsyncLocalStorage<Current>();
  const ac = (
    globalThis as {
      AsyncContext?: {
        Variable?: new <T>() => { get(): T | undefined; run<R>(v: T, fn: () => R): R };
      };
    }
  ).AsyncContext;
  if (ac?.Variable) {
    const v = new ac.Variable<Current>();
    return { getStore: () => v.get(), run: (value, fn) => v.run(value, fn) };
  }
  return undefined;
}

// One store per realm (a Worker and the Durable Objects it calls share the module twice when
// bundled apart), so that a call made inside an invocation finds it.
const STORE_KEY = Symbol.for("cellb.telemetry.current");
const realm = globalThis as unknown as Record<symbol, Store<Current> | null | undefined>;
if (realm[STORE_KEY] === undefined) realm[STORE_KEY] = makeStore() ?? null;
const store = realm[STORE_KEY] ?? undefined;

/** The invocation and span the running code is in, if it is traced. */
export function currentSpan(): Current | undefined {
  return store?.getStore();
}

/** Runs `fn` outside any span: what an exporter does is not part of the invocation it exports. */
export function outsideSpans<R>(fn: () => R): R {
  return store ? store.run(undefined as unknown as Current, fn) : fn();
}

// The span of a caller on another node (workerd's `startEvent.userSpanContext`), for the call
// it makes here: one store per realm too.
const REMOTE_KEY = Symbol.for("cellb.telemetry.remoteParent");
const remoteRealm = globalThis as unknown as Record<symbol, Store<unknown> | null | undefined>;
if (remoteRealm[REMOTE_KEY] === undefined) remoteRealm[REMOTE_KEY] = makeStore() ?? null;
const remoteStore = (remoteRealm[REMOTE_KEY] ?? undefined) as Store<SpanContext> | undefined;

/**
 * Runs `fn` as code called from span `parent` of another node, whose trace the calls `fn` makes
 * continue (a cluster peer's `startEvent.userSpanContext`, statewalker/cellb.dev#515).
 */
export function withRemoteParent<R>(parent: SpanContext | undefined, fn: () => R): R {
  return parent && remoteStore ? remoteStore.run(parent, fn) : fn();
}

/** The current span as the trace a call continues. */
export function currentSpanContext(): SpanContext | undefined {
  const c = currentSpan();
  if (c) return { traceId: c.invocation.traceId, spanId: c.spanId, flags: c.invocation.flags };
  return remoteStore?.getStore();
}

/**
 * Runs `fn` in a child span `name` of the current span; without one, runs `fn` alone. `finish`
 * adds the attributes known once `fn` is done.
 */
export async function withSpan<T>(
  name: string,
  attributes: Attributes,
  fn: () => Promise<T>,
  finish?: (result: T, attributes: Attributes) => void,
): Promise<T> {
  const current = currentSpan();
  if (!current) return fn();
  const span = current.invocation.openSpan(name, current.spanId);
  if (!span) return fn();
  let result: T;
  try {
    result = await current.invocation.runIn(span, fn);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    current.invocation.closeSpan(span, attributes, { message, code: StatusCode.Error });
    throw e;
  }
  finish?.(result, attributes);
  current.invocation.closeSpan(span, attributes);
  return result;
}

// --- telemetry ----------------------------------------------------------------------------

const defaultNow = (): bigint => {
  const ms = performance.timeOrigin + performance.now();
  return BigInt(Math.floor(ms)) * 1_000_000n + BigInt(Math.floor((ms % 1) * 1e6));
};

const defaultRandomHex = (bytes: number): string => {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  let hex = "";
  for (const x of b) hex += x.toString(16).padStart(2, "0");
  return /^0+$/.test(hex) ? defaultRandomHex(bytes) : hex;
};

export class Telemetry {
  readonly sink: TelemetrySink;
  readonly sampleRatio: number;
  readonly instanceId?: string;
  readonly now: () => bigint;
  readonly randomHex: (bytes: number) => string;
  readonly random: () => number;

  constructor(opts: TelemetryOptions) {
    this.sink = opts.sink;
    this.sampleRatio = opts.sampleRatio ?? 1;
    this.instanceId = opts.instanceId;
    this.now = opts.now ?? defaultNow;
    this.randomHex = opts.randomHex ?? defaultRandomHex;
    this.random = opts.random ?? Math.random;
  }

  /**
   * Runs one invocation: `run` gets the invocation and returns the handler's result; `outcome`
   * reads from the result what the root span reports (a fetch's status). A thrown error is the
   * invocation's exception: its outcome is `exception`, and the error is thrown on. When the
   * invocation lasts beyond the result (a request answered with a WebSocket lasts as long as
   * the session), `outcome` returns a promise of how it ends: the result is returned at once,
   * and the invocation ends when the promise settles.
   */
  async invocation<T>(
    opts: InvocationOptions,
    run: (invocation: Invocation) => Promise<T>,
    outcome?: (result: T, root: Attributes) => void | Promise<InvocationEnd>,
  ): Promise<T> {
    const inv = new Invocation(this, opts);
    try {
      const result = await inv.runIn(inv.current, () => run(inv));
      const later = outcome?.(result, inv.rootAttributes);
      if (later)
        later
          .then(
            (end) => {
              if (end.error !== undefined) inv.exception(end.error);
              inv.end(end.outcome);
            },
            (e) => {
              inv.exception(e);
              inv.end("exception");
            },
          )
          // Nothing waits for it: what fails in the telemetry is not the Worker's.
          .catch(() => {});
      else inv.end("ok");
      return result;
    } catch (e) {
      inv.exception(e);
      inv.end("exception");
      throw e;
    }
  }
}

interface OpenSpan {
  id: string;
  parentSpanId: string;
  name: string;
  start: bigint;
  sequenceNumber: number;
  events: OtlpSpan["events"];
}

export class Invocation {
  readonly telemetry: Telemetry;
  readonly traceId: string;
  readonly flags: number;
  readonly rootAttributes = new Attributes();
  readonly #resource: KeyValue[];
  readonly #defaults = new Attributes();
  readonly #root: OpenSpan;
  readonly #open = new Map<string, OpenSpan>();
  #closed: OtlpSpan[] = [];
  #logs: OtlpLogRecord[] = [];
  #sequence = 0;
  #rootClosed = false;
  readonly #startedMs = performance.now();
  /** The span logs and subrequests of the handler belong to (jsrpc: its `jsRpcCall`). */
  readonly current: OpenSpan;
  readonly opts: InvocationOptions;

  constructor(telemetry: Telemetry, opts: InvocationOptions) {
    this.telemetry = telemetry;
    this.opts = opts;
    const parent = opts.parent;
    this.traceId = parent?.traceId ?? telemetry.randomHex(16);
    // A trace's sampling is decided where it starts; a call follows its caller's.
    this.flags = parent ? parent.flags : telemetry.random() < telemetry.sampleRatio ? 1 : 0;
    const resource = new Attributes()
      .push("service.name", opts.service)
      .push("telemetry.sdk.name", "workers-runtime")
      .push("telemetry.sdk.language", "js");
    if (opts.entrypoint !== undefined) {
      resource.push("cloudflare.entrypoint", opts.entrypoint);
      this.#defaults.push("cloudflare.entrypoint", opts.entrypoint);
    }
    if (telemetry.instanceId !== undefined)
      resource.push("service.instance.id", telemetry.instanceId);
    if (opts.durableObjectId !== undefined)
      this.#defaults.push("cloudflare.durable_object.id", opts.durableObjectId);
    this.#resource = resource.list;

    const event = opts.event;
    // biome-ignore lint/style/noNonNullAssertion: the root opens in an empty buffer
    this.#root = this.openSpan(
      event.type === "fetch" ? event.request.method : event.type,
      parent?.spanId ?? "",
    )!;
    describeInvocation(this.rootAttributes, event);
    this.current = this.#root;
    if (event.type === "jsrpc") {
      // The callee's side of the call: the span its logs and subrequests belong to.
      // biome-ignore lint/style/noNonNullAssertion: the second span of an empty buffer
      const call = this.openSpan("jsRpcCall", this.#root.id)!;
      this.current = call;
      this.#jsRpcCall = { span: call, method: event.method, caller: parent?.spanId };
      this.rootAttributes.push("jsrpc.method", event.method);
      this.rootAttributes.push("cloudflare.rpcMethod", event.method);
    }
  }

  #jsRpcCall?: { span: OpenSpan; method: string; caller?: string };

  get sampled(): boolean {
    return (this.flags & 1) === 1;
  }

  /** Runs `fn` with `span` as the current span. */
  runIn<R>(span: OpenSpan, fn: () => R): R {
    return store ? store.run({ invocation: this, spanId: span.id }, fn) : fn();
  }

  openSpan(name: string, parentSpanId: string): OpenSpan | undefined {
    if (this.#open.size >= MAX_OPEN_SPANS) return undefined;
    const span: OpenSpan = {
      id: this.telemetry.randomHex(8),
      parentSpanId,
      name,
      start: this.telemetry.now(),
      sequenceNumber: ++this.#sequence,
      events: [],
    };
    this.#open.set(span.id, span);
    return span;
  }

  closeSpan(span: OpenSpan, attributes: Attributes, status?: OtlpSpan["status"]): void {
    if (!this.#open.delete(span.id)) return;
    this.#write(span, this.telemetry.now(), attributes, status);
    if (this.#rootClosed) this.#flushSpans();
  }

  /** A console call of the handler. */
  log(level: Level, args: unknown[], spanId = this.current.id): void {
    const attributes = new Attributes();
    const errors = consoleErrors(args);
    if (errors) attributes.push("cloudflare.log.error_info", errorInfoValue(errors));
    this.#addLog(spanId, level, consoleBody(args), attributes, "");
  }

  /** An uncaught exception: an event of the root span and a log record. */
  exception(e: unknown): void {
    const info = errorInfoOf(e);
    const now = this.telemetry.now();
    // Each only when not empty (workerd 1.20261217's span and log buffers).
    const attributes = new Attributes();
    if (info.name !== "") attributes.push("exception.type", info.name);
    if (info.message !== "") attributes.push("exception.message", info.message);
    if (info.stack) attributes.push("exception.stacktrace", info.stack);
    this.#root.events.push({ time: now, name: "exception", attributes: attributes.list });
    this.#addLog(this.current.id, "error", { string: info.message }, attributes, "exception");
  }

  /** Closes the root span with the invocation's outcome and exports what it holds. */
  end(outcome: string): void {
    if (this.#jsRpcCall) {
      const { span, method, caller } = this.#jsRpcCall;
      const a = new Attributes()
        .push("jsrpc.method", method)
        .push("jsrpc.target_kind", "entrypoint")
        .push("jsrpc.operation", "call");
      if (caller) a.push("jsrpc.caller_span_id", caller);
      this.closeSpan(span, a);
    }
    const wallMs = Math.floor(performance.now() - this.#startedMs);
    this.rootAttributes
      .push("cloudflare.outcome", outcome)
      .push("cpu_time_ms", 0)
      .push("wall_time_ms", wallMs);
    this.#rootClosed = true;
    if (this.#open.delete(this.#root.id))
      this.#write(this.#root, this.telemetry.now(), this.rootAttributes);
    this.#flushSpans();
    this.#flushLogs();
  }

  #addLog(spanId: string, level: Level, body: AnyValue, attributes: Attributes, event: string) {
    attributes.setDefaults(this.#defaults);
    this.#logs.push({
      time: this.telemetry.now(),
      severityNumber: SEVERITY[level],
      severityText: level,
      body,
      attributes: attributes.list,
      flags: this.flags,
      traceId: this.traceId,
      spanId,
      eventName: event,
    });
    if (this.#rootClosed) this.#flushLogs();
  }

  #write(span: OpenSpan, end: bigint, attributes: Attributes, status?: OtlpSpan["status"]) {
    const isRoot = span === this.#root;
    attributes.setDefaults(this.#defaults);
    attributes.set("cloudflare.invocation.sequence.number", span.sequenceNumber);
    let resolved = status;
    let errorType: string | undefined;
    if (!resolved || resolved.code === StatusCode.Unset) {
      errorType = derivedErrorType(attributes, isRoot);
      // An exception sets no status of its own (workerd 1.20261217): an uncaught one ends the
      // invocation with outcome `exception`, which gives ERROR with no message.
      if (errorType !== undefined)
        resolved = { message: resolved?.message ?? "", code: StatusCode.Error };
    }
    if (errorType !== undefined) attributes.push("error.type", errorType);
    this.#closed.push({
      traceId: this.traceId,
      spanId: span.id,
      parentSpanId: span.parentSpanId,
      name: span.name,
      kind: spanKind(span.name, attributes, isRoot),
      start: span.start,
      end: end > span.start ? end : span.start,
      attributes: attributes.list,
      events: span.events,
      status: resolved,
      flags: this.flags,
    });
  }

  #flushSpans() {
    if (!this.#closed.length) return;
    const spans = this.#closed;
    this.#closed = [];
    if (this.sampled)
      outsideSpans(() =>
        this.telemetry.sink.export({ signal: "traces", resource: this.#resource, spans }),
      );
  }

  #flushLogs() {
    if (!this.#logs.length) return;
    const records = this.#logs;
    this.#logs = [];
    if (this.sampled)
      outsideSpans(() =>
        this.telemetry.sink.export({ signal: "logs", resource: this.#resource, records }),
      );
  }
}

function errorInfoValue(errors: (ErrorInfo | undefined)[]): unknown[] {
  return errors.map((e) => {
    if (!e) return null;
    const o: Record<string, string> = { name: e.name, message: e.message };
    if (e.stack !== undefined) o.stack = e.stack;
    return o;
  });
}

// --- invocation-span.c++ --------------------------------------------------------------------

const HANDLER_TYPE: Record<InvocationEvent["type"], string> = {
  fetch: "fetch",
  jsrpc: "jsrpc",
  alarm: "alarm",
  scheduled: "scheduled",
  queue: "queue",
  hibernatableWebSocket: "hibernatableWebSocket",
};
const FAAS_TRIGGER: Record<InvocationEvent["type"], string> = {
  fetch: "http",
  jsrpc: "jsrpc",
  alarm: "timer",
  scheduled: "timer",
  queue: "pubsub",
  hibernatableWebSocket: "websocket",
};

/** `Date.prototype.toISOString()` of a time in milliseconds. */
const isoDate = (ms: number) => new Date(ms).toISOString();

function describeInvocation(a: Attributes, event: InvocationEvent) {
  a.push("faas.trigger", FAAS_TRIGGER[event.type]);
  a.push("cloudflare.handler_type", HANDLER_TYPE[event.type]);
  switch (event.type) {
    case "fetch": {
      a.push("http.request.method", event.request.method);
      setUrlTags(a, event.request.url);
      a.push("network.protocol.name", "http");
      // Header names lower-case and in order; only these, the rest may carry credentials.
      const headers = [...event.request.headers].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
      for (const [name, value] of headers) {
        if (name === "user-agent") a.push("user_agent.original", value);
        else if (name === "content-length") {
          const size = Number(value);
          if (/^\d+$/.test(value) && Number.isSafeInteger(size))
            a.push("http.request.body.size", size);
        } else if (name === "accept" || name === "accept-encoding" || name === "accept-language")
          a.push(`http.request.header.${name}`, value);
      }
      break;
    }
    case "scheduled":
      a.push("faas.cron", event.cron);
      a.push("cloudflare.scheduled_time", isoDate(event.scheduledTime));
      break;
    case "alarm":
      a.push("cloudflare.scheduled_time", isoDate(event.scheduledTime));
      break;
    case "queue":
      a.push("cloudflare.queue.name", event.queueName);
      a.push("cloudflare.queue.batch_size", event.batchSize);
      break;
  }
}

// --- rules.rs -----------------------------------------------------------------------------

function spanKind(name: string, a: Attributes, isRoot: boolean): number {
  if (isRoot) {
    const trigger = a.string("faas.trigger");
    return trigger === "timer" || trigger === "pubsub" || trigger === "email"
      ? SpanKind.Consumer
      : SpanKind.Server;
  }
  return name === "queue_send" || name === "durable_object_storage_setAlarm"
    ? SpanKind.Producer
    : SpanKind.Client;
}

function derivedErrorType(a: Attributes, isRoot: boolean): string | undefined {
  const status = a.int("http.response.status_code") ?? 0;
  if (isRoot) {
    const outcome = a.string("cloudflare.outcome");
    if (outcome !== undefined && outcome !== "ok") return outcome;
    return status >= 500 ? String(status) : undefined;
  }
  return status >= 400 ? String(status) : undefined;
}

/**
 * workerd's `setUrlTags` (io/span-url-tags.c++): `url.full` and, for an absolute URL, the parts
 * it is made of, set where the runtime tags a span with a URL. workerd 1.20261217 no longer
 * derives them from `url.full` when a span closes.
 */
export function setUrlTags(a: Attributes, full: string): Attributes {
  a.push("url.full", full);
  let url: URL;
  try {
    url = new URL(full);
  } catch {
    return a;
  }
  a.push("url.scheme", url.protocol.replace(/:$/, ""));
  a.push("server.address", url.hostname);
  // `port` is "" for the scheme's default, as workerd's OMITTED.
  if (url.port !== "") a.push("server.port", Number(url.port));
  a.push("url.path", url.pathname);
  if (url.search.length > 1) a.push("url.query", url.search.slice(1));
  return a;
}

// --- subrequests (the caller's side) -------------------------------------------------------

/** The attributes of an outgoing `fetch` (workerd's api/http.c++), before its response. */
export function fetchSpanAttributes(req: Request): Attributes {
  const a = new Attributes()
    .push("network.protocol.name", "http")
    .push("network.protocol.version", "HTTP/1.1")
    .push("http.request.method", req.method);
  setUrlTags(a, req.url);
  const h = req.headers;
  const ua = h.get("user-agent");
  if (ua !== null) a.push("user_agent.original", ua);
  for (const name of ["content-type", "content-length", "accept", "accept-encoding"]) {
    const v = h.get(name);
    if (v !== null) a.push(`http.request.header.${name}`, v);
  }
  return a;
}

/**
 * The response's attributes of an outgoing `fetch`: none for a request asking for a WebSocket
 * (`Upgrade: websocket`), whatever it is answered with, as workerd's api/http.c++ takes its
 * WebSocket path there and tags nothing.
 */
export function fetchResponseAttributes(res: Response, a: Attributes, req?: Request): void {
  if (req?.headers.get("upgrade")?.toLowerCase() === "websocket") return;
  a.push("http.response.status_code", res.status);
  const length = res.headers.get("content-length");
  if (length !== null && /^\d+$/.test(length)) a.push("http.response.body.size", Number(length));
  const ray = res.headers.get("cf-ray");
  if (ray !== null) a.push("cloudflare.ray_id", ray);
}
