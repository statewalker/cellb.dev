/**
 * OTLP's data model and its two encodings, as workerd writes them (`src/rust/otlp` in
 * cloudflare/workerd): `proto.rs` (field numbers) and `json.rs` (OTLP/JSON: ids as hex, 64-bit
 * integers and times as strings, empty fields left out).
 */

/** An OTLP `AnyValue`; `undefined` is a value with no field set (JSON `{}`). */
export type AnyValue =
  | { string: string }
  | { bool: boolean }
  | { int: number }
  | { double: number }
  | { array: (AnyValue | undefined)[] }
  | { kvlist: [string, AnyValue | undefined][] };

export type KeyValue = [key: string, value: AnyValue | undefined];

/** A value as OTLP carries a JavaScript one: integers as `int`, other numbers as `double`. */
export function anyValue(v: unknown): AnyValue | undefined {
  if (v == null) return undefined;
  if (typeof v === "string") return { string: v };
  if (typeof v === "boolean") return { bool: v };
  if (typeof v === "number")
    return Number.isSafeInteger(v) && !Object.is(v, -0) ? { int: v } : { double: v };
  if (typeof v === "bigint") return { int: Number(v) };
  if (Array.isArray(v)) return { array: v.map(anyValue) };
  if (typeof v === "object")
    return { kvlist: Object.entries(v).map(([k, x]) => [k, anyValue(x)] as KeyValue) };
  return { string: String(v) };
}

/** workerd's `Attributes`: ordered, a key once. */
export class Attributes {
  readonly list: KeyValue[] = [];
  push(key: string, value: unknown): this {
    this.list.push([key, anyValue(value)]);
    return this;
  }
  get(key: string): AnyValue | undefined {
    return this.list.find(([k]) => k === key)?.[1];
  }
  has(key: string): boolean {
    return this.list.some(([k]) => k === key);
  }
  set(key: string, value: unknown): this {
    const at = this.list.findIndex(([k]) => k === key);
    if (at < 0) return this.push(key, value);
    this.list[at] = [key, anyValue(value)];
    return this;
  }
  setDefault(key: string, value: unknown): this {
    return this.has(key) ? this : this.push(key, value);
  }
  setDefaults(defaults: Attributes): this {
    for (const [k, v] of defaults.list) if (!this.has(k)) this.list.push([k, v]);
    return this;
  }
  string(key: string): string | undefined {
    const v = this.get(key);
    return v && "string" in v ? v.string : undefined;
  }
  int(key: string): number | undefined {
    const v = this.get(key);
    return v && "int" in v ? v.int : undefined;
  }
}

export const SpanKind = { Internal: 1, Server: 2, Client: 3, Producer: 4, Consumer: 5 } as const;
export const StatusCode = { Unset: 0, Ok: 1, Error: 2 } as const;
export const Severity = { Unspecified: 0, Debug: 5, Info: 9, Warn: 13, Error: 17 } as const;

export interface OtlpEvent {
  time: bigint;
  name: string;
  attributes: KeyValue[];
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  kind: number;
  start: bigint;
  end: bigint;
  attributes: KeyValue[];
  events: OtlpEvent[];
  status?: { message: string; code: number };
  flags: number;
}

export interface OtlpLogRecord {
  time: bigint;
  severityNumber: number;
  severityText: string;
  body?: AnyValue;
  attributes: KeyValue[];
  flags: number;
  traceId: string;
  spanId: string;
  eventName: string;
}

/** One export request: a resource and one scope (`workers-runtime`), as workerd sends them. */
export interface TracesRequest {
  signal: "traces";
  resource: KeyValue[];
  spans: OtlpSpan[];
}
export interface LogsRequest {
  signal: "logs";
  resource: KeyValue[];
  records: OtlpLogRecord[];
}
export type ExportRequest = TracesRequest | LogsRequest;

export const SCOPE = "workers-runtime";

// --- OTLP/JSON (json.rs) ---------------------------------------------------------------------

class JsonObject {
  readonly #parts: string[] = [];
  key(k: string, raw: string): this {
    this.#parts.push(`${JSON.stringify(k)}:${raw}`);
    return this;
  }
  int(k: string, n: number): this {
    return n !== 0 ? this.key(k, String(n)) : this;
  }
  text(k: string, s: string): this {
    return s !== "" ? this.key(k, JSON.stringify(s)) : this;
  }
  hex(k: string, h: string): this {
    return h !== "" ? this.key(k, JSON.stringify(h)) : this;
  }
  quoted(k: string, n: bigint | number): this {
    return this.key(k, `"${n}"`);
  }
  attributes(k: string, kvs: KeyValue[]): this {
    return kvs.length ? this.key(k, `[${kvs.map(jsonKeyValue).join(",")}]`) : this;
  }
  end(): string {
    return `{${this.#parts.join(",")}}`;
  }
}

function jsonKeyValue([key, value]: KeyValue): string {
  const o = new JsonObject().key("key", JSON.stringify(key));
  if (value !== undefined) o.key("value", jsonAny(value));
  return o.end();
}

/** Rust's `serde_json` for an f64: integral values keep a `.0`, non-finite ones are `null`. */
function jsonDouble(d: number): string {
  if (!Number.isFinite(d)) return "null";
  return Number.isInteger(d) && Math.abs(d) < 1e16 ? `${d}.0` : String(d);
}

export function jsonAny(v: AnyValue | undefined): string {
  const o = new JsonObject();
  if (v === undefined) return o.end();
  if ("string" in v) o.key("stringValue", JSON.stringify(v.string));
  else if ("bool" in v) o.key("boolValue", String(v.bool));
  else if ("int" in v) o.quoted("intValue", v.int);
  else if ("double" in v) o.key("doubleValue", jsonDouble(v.double));
  else if ("array" in v)
    o.key("arrayValue", `{"values":[${v.array.map((x) => jsonAny(x)).join(",")}]}`);
  else o.key("kvlistValue", `{"values":[${v.kvlist.map(jsonKeyValue).join(",")}]}`);
  return o.end();
}

const jsonResource = (resource: KeyValue[]) =>
  `{"attributes":[${resource.map(jsonKeyValue).join(",")}]}`;

function jsonSpan(s: OtlpSpan): string {
  const o = new JsonObject()
    .hex("traceId", s.traceId)
    .hex("spanId", s.spanId)
    .hex("parentSpanId", s.parentSpanId)
    .key("name", JSON.stringify(s.name))
    .int("kind", s.kind)
    .quoted("startTimeUnixNano", s.start)
    .quoted("endTimeUnixNano", s.end)
    .attributes("attributes", s.attributes);
  if (s.events.length)
    o.key(
      "events",
      `[${s.events
        .map((e) =>
          new JsonObject()
            .quoted("timeUnixNano", e.time)
            .key("name", JSON.stringify(e.name))
            .attributes("attributes", e.attributes)
            .end(),
        )
        .join(",")}]`,
    );
  if (s.status)
    o.key(
      "status",
      new JsonObject().text("message", s.status.message).int("code", s.status.code).end(),
    );
  return o.int("flags", s.flags).end();
}

function jsonLogRecord(r: OtlpLogRecord): string {
  const o = new JsonObject()
    .quoted("timeUnixNano", r.time)
    .quoted("observedTimeUnixNano", r.time)
    .int("severityNumber", r.severityNumber)
    .text("severityText", r.severityText);
  if (r.body !== undefined) o.key("body", jsonAny(r.body));
  return o
    .attributes("attributes", r.attributes)
    .int("flags", r.flags)
    .hex("traceId", r.traceId)
    .hex("spanId", r.spanId)
    .text("eventName", r.eventName)
    .end();
}

function jsonResourceEntry(r: ExportRequest): string {
  const scope = `{"name":${JSON.stringify(SCOPE)}}`;
  return r.signal === "traces"
    ? `{"resource":${jsonResource(r.resource)},"scopeSpans":[{"scope":${scope},"spans":[${r.spans.map(jsonSpan).join(",")}]}]}`
    : `{"resource":${jsonResource(r.resource)},"scopeLogs":[{"scope":${scope},"logRecords":[${r.records.map(jsonLogRecord).join(",")}]}]}`;
}

/** OTLP/JSON of one or more requests of one signal (one entry per request). */
export function encodeJson(requests: ExportRequest[]): string {
  const key = requests[0]?.signal === "logs" ? "resourceLogs" : "resourceSpans";
  return `{"${key}":[${requests.map(jsonResourceEntry).join(",")}]}`;
}

// --- OTLP/protobuf (proto.rs) ----------------------------------------------------------------

class ProtoWriter {
  #buf = new Uint8Array(256);
  #len = 0;
  #reserve(n: number) {
    if (this.#len + n <= this.#buf.length) return;
    let size = this.#buf.length * 2;
    while (size < this.#len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.#buf.subarray(0, this.#len));
    this.#buf = next;
  }
  varint(n: bigint | number) {
    let v = BigInt.asUintN(64, BigInt(n));
    this.#reserve(10);
    while (v >= 0x80n) {
      this.#buf[this.#len++] = Number(v & 0x7fn) | 0x80;
      v >>= 7n;
    }
    this.#buf[this.#len++] = Number(v);
  }
  tag(field: number, wire: number) {
    this.varint((field << 3) | wire);
  }
  bytes(field: number, data: Uint8Array) {
    this.tag(field, 2);
    this.varint(data.length);
    this.#reserve(data.length);
    this.#buf.set(data, this.#len);
    this.#len += data.length;
  }
  string(field: number, s: string, always = false) {
    if (s !== "" || always) this.bytes(field, new TextEncoder().encode(s));
  }
  hex(field: number, h: string) {
    if (h !== "") this.bytes(field, hexBytes(h));
  }
  message(field: number, write: (w: ProtoWriter) => void) {
    const inner = new ProtoWriter();
    write(inner);
    this.bytes(field, inner.finish());
  }
  uint(field: number, n: number) {
    if (n !== 0) {
      this.tag(field, 0);
      this.varint(n);
    }
  }
  fixed64(field: number, n: bigint) {
    if (n === 0n) return;
    this.tag(field, 1);
    this.#reserve(8);
    new DataView(this.#buf.buffer).setBigUint64(this.#len, n, true);
    this.#len += 8;
  }
  fixed32(field: number, n: number) {
    if (n === 0) return;
    this.tag(field, 5);
    this.#reserve(4);
    new DataView(this.#buf.buffer).setUint32(this.#len, n, true);
    this.#len += 4;
  }
  double(field: number, d: number) {
    this.tag(field, 1);
    this.#reserve(8);
    new DataView(this.#buf.buffer).setFloat64(this.#len, d, true);
    this.#len += 8;
  }
  finish(): Uint8Array {
    return this.#buf.slice(0, this.#len);
  }
}

function hexBytes(h: string): Uint8Array {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function protoAny(w: ProtoWriter, v: AnyValue | undefined) {
  if (v === undefined) return;
  if ("string" in v) w.string(1, v.string, true);
  else if ("bool" in v) {
    w.tag(2, 0);
    w.varint(v.bool ? 1 : 0);
  } else if ("int" in v) {
    w.tag(3, 0);
    w.varint(BigInt(v.int));
  } else if ("double" in v) w.double(4, v.double);
  else if ("array" in v)
    w.message(5, (a) => {
      for (const x of v.array) a.message(1, (e) => protoAny(e, x));
    });
  else
    w.message(6, (l) => {
      for (const kv of v.kvlist) l.message(1, (e) => protoKeyValue(e, kv));
    });
}

function protoKeyValue(w: ProtoWriter, [key, value]: KeyValue) {
  w.string(1, key);
  if (value !== undefined) w.message(2, (a) => protoAny(a, value));
}

function protoResource(w: ProtoWriter, resource: KeyValue[]) {
  w.message(1, (r) => {
    for (const kv of resource) r.message(1, (e) => protoKeyValue(e, kv));
  });
}

function protoSpan(w: ProtoWriter, s: OtlpSpan) {
  w.hex(1, s.traceId);
  w.hex(2, s.spanId);
  w.hex(4, s.parentSpanId);
  w.string(5, s.name);
  w.uint(6, s.kind);
  w.fixed64(7, s.start);
  w.fixed64(8, s.end);
  for (const kv of s.attributes) w.message(9, (e) => protoKeyValue(e, kv));
  for (const ev of s.events)
    w.message(11, (e) => {
      e.fixed64(1, ev.time);
      e.string(2, ev.name);
      for (const kv of ev.attributes) e.message(3, (a) => protoKeyValue(a, kv));
    });
  const status = s.status;
  if (status)
    w.message(15, (st) => {
      st.string(2, status.message);
      st.uint(3, status.code);
    });
  w.fixed32(16, s.flags);
}

function protoLogRecord(w: ProtoWriter, r: OtlpLogRecord) {
  w.fixed64(1, r.time);
  w.uint(2, r.severityNumber);
  w.string(3, r.severityText);
  const body = r.body;
  if (body !== undefined) w.message(5, (b) => protoAny(b, body));
  for (const kv of r.attributes) w.message(6, (e) => protoKeyValue(e, kv));
  w.fixed32(8, r.flags);
  w.hex(9, r.traceId);
  w.hex(10, r.spanId);
  w.fixed64(11, r.time);
  w.string(12, r.eventName);
}

/**
 * OTLP/protobuf of one or more requests of one signal: `ExportTraceServiceRequest` or
 * `ExportLogsServiceRequest`, one resource entry per request.
 */
export function encodeProtobuf(requests: ExportRequest[]): Uint8Array {
  const w = new ProtoWriter();
  for (const r of requests)
    w.message(1, (res) => {
      protoResource(res, r.resource);
      res.message(2, (scope) => {
        scope.message(1, (s) => s.string(1, SCOPE));
        if (r.signal === "traces")
          for (const sp of r.spans) scope.message(2, (x) => protoSpan(x, sp));
        else for (const rec of r.records) scope.message(2, (x) => protoLogRecord(x, rec));
      });
    });
  return w.finish();
}
