# Telemetry: OTLP traces and logs

CellB exports traces and logs as workerd does (cloudflare/workerd, from 2026-12; its `src/rust/otlp`
and the bundled telemetry Worker). A collector that takes workerd's telemetry takes CellB's. The
reference is a recording of `workerd serve` 1.20261207.1 (`test/fixtures/telemetry/`), and P93
(`test/p93-telemetry-otlp.test.ts`) checks that CellB sends the same requests for the same Worker.
Only ids, times and stacks may differ.

## Turning it on

`cellb serve` reads workerd's variables:

```sh
# to an OTLP/HTTP collector (protobuf by default)
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 \
OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer%20xyz" \
cellb serve --format workerd ./app

# or into the cluster bucket, as workerd's bundled telemetry Worker writes it
WORKERD_OTEL=1 cellb serve --format workerd ./app
```

| Variable | Meaning |
| --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | The collector; requests go to `<endpoint>/v1/traces` and `<endpoint>/v1/logs`. |
| `OTEL_EXPORTER_OTLP_HEADERS` | `k=v,k=v`, values percent-encoded. |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf` (default) or `http/json`. |
| `OTEL_TRACES_SAMPLER_ARG` | The share of traces kept, 0 to 1 (default 1). An unsampled invocation exports neither spans nor logs. |
| `WORKERD_OTEL=1` | Write rows into the bucket instead of sending them to a collector. Exclusive with the endpoint. |

workerd requires `--experimental` for `WORKERD_OTEL=1`. `cellb serve` has no such flag and always
allows it. With `WORKERD_OTEL=1`, each batch becomes one gzipped NDJSON file, at
`services/telemetry/{traces,logs}/yyyy/mm/dd/hh/<ms>-<8 hex>.ndjson.gz` under the bucket's prefix.
That is where a workerd cluster's telemetry Worker writes, so one query reads both. The row columns
are the telemetry Worker's (schema v0-unstable): `service`, `node`, `trace_id`, `span_id`, `name`,
`kind`, `start_unix_us`, `duration_us`, `ok`, `error`, `durable_object_id`, `url`,
`http_status`, `attributes` for spans, and the log equivalents.

Exports go out as workerd sends them: up to 16 at once, 4096 queued, batches up to 1 MiB, a 10 s
timeout. A failed batch is dropped, not retried.

In code, pass a `Telemetry` to the runtime:

```ts
import { createCellRuntime } from "@statewalker/cellb";
import { createTelemetry, telemetryFromEnvironment } from "@statewalker/cellb/telemetry";

const otel = createTelemetry(telemetryFromEnvironment(process.env), { instanceId: "node-1" });
const runtime = createCellRuntime({ /* … */, scriptName: "app", telemetry: otel?.telemetry });
// …
await otel?.close(); // flushes, then unhooks console and fetch
```

## What is traced

Each invocation is a trace with a root span, as workerd's:

| Invocation | Root span | Kind |
| --- | --- | --- |
| HTTP request (Worker or Durable Object) | the method (`GET`) | Server |
| Durable Object RPC call | `jsrpc`, with a `jsRpcCall` child | Server |
| alarm | `alarm` | Server |
| cron | `scheduled` | Consumer |
| queue batch | `queue` | Server |

Within an invocation:

- `fetch()` gives a `fetch` span (Client) with `url.*`, `server.*` and `http.*` attributes.
- A Durable Object stub's `fetch` gives `durable_object_subrequest` > `fetch`. Its RPC call gives
  `durable_object_subrequest` > `jsRpcSession` > `jsRpcCall`. The callee's trace continues the
  caller's, with the caller's span as its parent.
- `console.debug/log/info/warn/error` become log records of the current span. The body is the JSON
  array of the arguments, as workerd serializes them. Errors get `cloudflare.log.error_info`.
- An uncaught exception adds an `exception` log record and span event, and sets `error.type` and
  status code 2 on the root.

The resource carries `service.name` (the wrangler `name`), `service.instance.id` (the node),
`telemetry.sdk.name=workers-runtime` and `cloudflare.entrypoint`. The scope is `workers-runtime`.

## Not yet

These are tracked in statewalker/cellb.dev issues:

- Storage and binding spans (`durable_object_storage_*`, KV, R2, D1, `queue_send`).
- Hibernatable WebSocket events.
- `traceparent` across nodes: a call to an object another node owns starts a new trace there.
- Consoles of dynamic Worker isolates.
- `cpu_time_ms` is always 0.
- The browser host exports nothing.

As in workerd, an inbound `traceparent` header is not honoured: every request starts a trace.
