---
"@statewalker/cellb": minor
---

OTLP traces and logs, as workerd exports them: `createTelemetry` (or `CellRuntimeOptions.telemetry`) traces every invocation (fetch, RPC, alarm, cron, queue) and its `fetch` subrequests and Durable Object calls, and puts `console.*` calls in its logs. The requests match workerd 1.20261207's byte for byte (OTLP/HTTP protobuf or JSON). `cellb serve` reads workerd's variables: `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_PROTOCOL` and `OTEL_TRACES_SAMPLER_ARG` send them to a collector. `WORKERD_OTEL=1` writes gzipped NDJSON rows under the bucket's `services/telemetry/`, as a workerd cluster's telemetry Worker writes them.
