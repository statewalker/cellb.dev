/**
 * Telemetry as workerd exports it (cloudflare/workerd from 2026-12): traces and logs of every
 * invocation, over OTLP/HTTP to a collector (`OTEL_EXPORTER_OTLP_ENDPOINT`), or as gzipped NDJSON
 * files in a store (`WORKERD_OTEL=1`). See `docs/telemetry.md`.
 */

import type { TelemetrySettings } from "./environment.js";
import { OtlpHttpExporter, type TelemetryStore, TelemetryStoreSink } from "./exporter.js";
import {
  currentSpan,
  fetchResponseAttributes,
  fetchSpanAttributes,
  type Level,
  Telemetry,
  type TelemetrySink,
  withSpan,
} from "./tracer.js";

export * from "./environment.js";
export * from "./exporter.js";
export * from "./otlp.js";
export * from "./tracer.js";

const LEVELS: Level[] = ["debug", "error", "info", "log", "warn"];
const PATCHED = Symbol.for("cellb.telemetry.globals");

type Globals = {
  [PATCHED]?: { fetch: typeof fetch; users: number; restore(): void };
};

/**
 * Hooks the realm's `console` (debug, error, info, log, warn, as workerd's console decorator) and
 * `fetch`: inside a traced invocation, a console call becomes a log record of it and a fetch a
 * `fetch` span. Outside one, both behave as before. Returns the original `fetch` (for exporters)
 * and an uninstall function; installs once per realm, counted.
 */
export function instrumentGlobals(): { fetch: typeof fetch; uninstall(): void } {
  const g = globalThis as unknown as Globals;
  let state = g[PATCHED];
  if (!state) {
    const console_ = globalThis.console as unknown as Record<Level, (...a: unknown[]) => void>;
    const originals = Object.fromEntries(LEVELS.map((l) => [l, console_[l]])) as Record<
      Level,
      (...a: unknown[]) => void
    >;
    for (const level of LEVELS)
      console_[level] = function (this: unknown, ...args: unknown[]) {
        const current = currentSpan();
        if (current) {
          try {
            current.invocation.log(level, args, current.spanId);
          } catch {
            // telemetry never breaks console
          }
        }
        return originals[level].apply(this, args);
      };
    const originalFetch = globalThis.fetch;
    const tracedFetch = (input: RequestInfo | URL, init?: RequestInit) => {
      if (!currentSpan()) return originalFetch(input, init);
      const req = new Request(input, init);
      return withSpan(
        "fetch",
        fetchSpanAttributes(req),
        () => originalFetch(req),
        (res, a) => fetchResponseAttributes(res, a, req),
      );
    };
    globalThis.fetch = tracedFetch as typeof fetch;
    state = {
      fetch: originalFetch,
      users: 0,
      restore() {
        for (const level of LEVELS) console_[level] = originals[level];
        if (globalThis.fetch === tracedFetch) globalThis.fetch = originalFetch;
      },
    };
    g[PATCHED] = state;
  }
  const s = state;
  s.users++;
  let done = false;
  return {
    fetch: s.fetch,
    uninstall() {
      if (done) return;
      done = true;
      if (--s.users === 0) {
        s.restore();
        delete g[PATCHED];
      }
    },
  };
}

export interface CreatedTelemetry {
  telemetry: Telemetry;
  /** Waits for queued exports (stop). */
  flush(): Promise<void>;
  /** Flushes, then removes the console and fetch hooks. */
  close(): Promise<void>;
}

/**
 * The telemetry the settings ask for, or undefined when off. `store` is where `WORKERD_OTEL=1`
 * writes (a bucket's `telemetry/` prefix, or `<state>/telemetry`); `instanceId` is the node's id.
 */
export function createTelemetry(
  settings: TelemetrySettings,
  opts: {
    store?: TelemetryStore;
    instanceId?: string;
    onError?: (e: unknown) => void;
    /** An extra sink (tests). */
    sink?: TelemetrySink;
  } = {},
): CreatedTelemetry | undefined {
  if (settings.kind === "off" && !opts.sink) return undefined;
  const globals = instrumentGlobals();
  let sink: TelemetrySink & { flush?(): Promise<void> };
  if (settings.kind === "collector")
    sink = new OtlpHttpExporter({
      endpoint: settings.collector.url,
      headers: settings.collector.headers,
      json: settings.collector.json,
      fetch: globals.fetch,
    });
  else if (settings.kind === "store") {
    if (!opts.store) throw new Error("WORKERD_OTEL=1: no telemetry store");
    sink = new TelemetryStoreSink(opts.store, opts.onError);
  } else sink = { export() {} };
  const extra = opts.sink;
  const telemetry = new Telemetry({
    sink: extra
      ? {
          export(r) {
            sink.export(r);
            extra.export(r);
          },
        }
      : sink,
    sampleRatio: settings.kind === "off" ? 1 : settings.sampleRatio,
    instanceId: opts.instanceId,
  });
  const flush = async () => {
    await sink.flush?.();
  };
  return {
    telemetry,
    flush,
    async close() {
      await flush();
      globals.uninstall();
    },
  };
}
