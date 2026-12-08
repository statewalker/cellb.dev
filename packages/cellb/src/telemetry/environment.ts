/**
 * The OpenTelemetry environment variables, read as `workerd serve` reads them
 * (`src/workerd/server/server/telemetry.rs` and `cli/config.rs` in cloudflare/workerd).
 */

export const WORKERD_OTEL = "WORKERD_OTEL";
export const ENDPOINT = "OTEL_EXPORTER_OTLP_ENDPOINT";

export interface CollectorSettings {
  url: string;
  headers: [string, string][];
  /** `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`; `http/protobuf` (the default) otherwise. */
  json: boolean;
}

export type TelemetrySettings =
  | { kind: "off" }
  /** `OTEL_EXPORTER_OTLP_ENDPOINT`: OTLP/HTTP to a collector. */
  | { kind: "collector"; collector: CollectorSettings; sampleRatio: number }
  /** `WORKERD_OTEL=1`: gzipped NDJSON files in the telemetry store. */
  | { kind: "store"; sampleRatio: number };

type Env = Record<string, string | undefined>;

/** `OTEL_TRACES_SAMPLER_ARG`, a ratio from 0 to 1, or 1 when unset. */
export function sampleRatio(env: Env): number {
  const NAME = "OTEL_TRACES_SAMPLER_ARG";
  const v = env[NAME];
  if (v === undefined || v === "") return 1;
  const r = Number(v);
  if (v.trim() === "" || !Number.isFinite(r) || r < 0 || r > 1)
    throw new Error(`${NAME}=${v}: expected a ratio from 0 to 1`);
  return r;
}

/** `OTEL_EXPORTER_OTLP_HEADERS`: comma-separated `name=value`, values percent-encoded. */
function headers(list: string): [string, string][] {
  return list
    .split(",")
    .filter((h) => h.trim() !== "")
    .map((h) => {
      const at = h.indexOf("=");
      if (at < 0) throw new Error(`OTEL_EXPORTER_OTLP_HEADERS: ${h}: expected name=value`);
      let value = h.slice(at + 1).trim();
      try {
        value = decodeURIComponent(value);
      } catch {
        // workerd decodes lossily; an invalid escape stays as written
      }
      return [h.slice(0, at).trim(), value] as [string, string];
    });
}

/** `Collector::read`: undefined when `OTEL_EXPORTER_OTLP_ENDPOINT` is unset. */
export function readCollector(env: Env): CollectorSettings | undefined {
  const text = env[ENDPOINT];
  if (text === undefined || text === "") return undefined;
  const bad = () =>
    new Error(`${ENDPOINT}=${text}: expected an http(s) URL with no query or fragment`);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw bad();
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.hostname === "" ||
    url.search !== "" ||
    url.hash !== "" ||
    text.includes("?") ||
    text.includes("#")
  )
    throw bad();
  const list = env.OTEL_EXPORTER_OTLP_HEADERS;
  const protocol = env.OTEL_EXPORTER_OTLP_PROTOCOL || undefined;
  if (protocol !== undefined && protocol !== "http/protobuf" && protocol !== "http/json")
    throw new Error(`OTEL_EXPORTER_OTLP_PROTOCOL=${protocol}: expected http/protobuf or http/json`);
  return {
    url: url.href.replace(/\/+$/, ""),
    headers: list ? headers(list) : [],
    json: protocol === "http/json",
  };
}

/**
 * What the environment asks for, with workerd's errors: `WORKERD_OTEL` is 0 or 1; it and
 * `OTEL_EXPORTER_OTLP_ENDPOINT` exclude each other; `WORKERD_OTEL=1` needs `experimental`.
 */
export function telemetryFromEnvironment(env: Env, experimental = true): TelemetrySettings {
  const otel = env[WORKERD_OTEL];
  let bundled: boolean;
  if (otel === undefined || otel === "" || otel === "0") bundled = false;
  else if (otel === "1") bundled = true;
  else
    throw new Error(
      `${WORKERD_OTEL}=${otel}: expected 0 or 1. For a collector, set ${ENDPOINT} instead.`,
    );
  const collector = readCollector(env);
  if (bundled && collector) throw new Error(`Set only one of ${WORKERD_OTEL} and ${ENDPOINT}.`);
  const ratio = sampleRatio(env);
  if (bundled) {
    if (!experimental) throw new Error(`${WORKERD_OTEL}=1 requires --experimental.`);
    return { kind: "store", sampleRatio: ratio };
  }
  if (collector) return { kind: "collector", collector, sampleRatio: ratio };
  return { kind: "off" };
}
