/**
 * The signal of a request a Worker receives, as CellB merges it: its own (a front-end's, or a
 * caller's call through a Fetcher), and the host's closing (`closingWith`).
 */
import {
  clientDisconnected,
  ignoreForSubrequests,
  markNeverAborts,
  type RequestSignalFlags,
} from "../ws/request-signal.js";
import { guardWorkerSignal } from "./dispatch-exceptions.js";

/** How `closingWith` merges a request's signal. */
export interface ClosingOptions {
  /**
   * Whether the request's own signal stays in it (default true): a front-end's, which aborts when
   * the client goes away (workerd's `enable_request_signal`; ws/request-signal.ts).
   */
  own?: boolean;
  /** Whether a subrequest made with it does not take it (no `request_signal_passthrough`). */
  ignoreForSubrequests?: boolean;
  /**
   * Whether its own signal is a caller's call (`fetchThrough`'s, a stub's): aborted, the request's
   * signal aborts with workerd's reason for a client gone (`clientDisconnected`), not the caller's.
   */
  called?: boolean;
}

/**
 * How a Worker's flags make the signal of a request one of its entrypoints receives through a
 * Fetcher (a Durable Object's stub, `ctx.exports`, a service binding), as workerd's
 * worker-entrypoint.c++ makes it for every request: it aborts once the caller gives up on the call
 * before it is over under `enable_request_signal` (`enabled`, default true) and never so without;
 * a subrequest takes it under `request_signal_passthrough` (`passthrough`) only.
 */
export const calledWith = (flags: RequestSignalFlags = {}): ClosingOptions => ({
  own: flags.enabled ?? true,
  ignoreForSubrequests: !(flags.passthrough ?? false),
  called: true,
});

/**
 * The request as the object sees it: its signal also aborts when the host closes (the runtime
 * shuts down), as on Cloudflare when the client goes away; a long poll or an SSE stream that
 * waits on it then ends instead of running on into a closed database.
 *
 * The request is not copied: its `signal` becomes a getter that builds the merged signal the
 * first time it is read. Copying a Request and merging two signals cost about 7 µs a request, as
 * much as a small handler's whole turn, and most handlers never read the signal. The request is
 * the caller's own object (`runtime.fetch`) or a stub's fresh copy (a Durable Object's `fetch`);
 * `cf` and the upgrade's `headers` that cellb sets on it stay as they are. A copy the handler
 * makes itself (`new Request(req)`) takes the merged signal too (WorkersRequest), as workerd's
 * copy takes the request's.
 */
export function closingWith(
  req: Request,
  closing: AbortSignal,
  {
    own: keepOwn = true,
    ignoreForSubrequests: ignore = false,
    called = false,
  }: ClosingOptions = {},
): Request {
  if (closing.aborted) return req;
  const own = signalOf(req);
  // Its own signal (never the runtime's shared one), whose listeners' exceptions are the Worker's
  // (core/dispatch-exceptions.ts).
  const merge = (before: AbortSignal | undefined) => {
    const kept = keepOwn && before ? (called ? disconnectedBy(before) : before) : undefined;
    const merged = guardWorkerSignal(AbortSignal.any(kept ? [kept, closing] : [closing]));
    // Without the request's own (no `enable_request_signal`), workerd's incoming request holds a
    // signal that never aborts, which a copy does not take (ws/request-signal.ts).
    if (!keepOwn) markNeverAborts(merged);
    return ignore ? ignoreForSubrequests(merged) : merged;
  };
  let merged: AbortSignal | undefined;
  try {
    Object.defineProperty(req, "signal", {
      configurable: true,
      enumerable: false,
      get: () => {
        merged ??= merge(own());
        return merged;
      },
    });
    return req;
  } catch {
    // A request whose `signal` cannot be redefined: a copy with the merged signal, as before.
    const r = new Request(req, { signal: merge(req.signal) });
    guardWorkerSignal(r.signal);
    if (ignore) ignoreForSubrequests(r.signal);
    if (!keepOwn) markNeverAborts(r.signal);
    for (const k of ["cf", "headers"]) {
      const d = Object.getOwnPropertyDescriptor(req, k);
      if (d) Object.defineProperty(r, k, d);
    }
    return r;
  }
}

/** A signal that aborts with workerd's reason for a client gone once `gone` aborts. */
function disconnectedBy(gone: AbortSignal): AbortSignal {
  const controller = new AbortController();
  const abort = () => controller.abort(clientDisconnected());
  if (gone.aborted) abort();
  else gone.addEventListener("abort", abort, { once: true });
  return controller.signal;
}

/** Reads `req.signal` as it is now: a getter set by an earlier `closingWith`, or the Request's own. */
function signalOf(req: Request): () => AbortSignal | undefined {
  for (let o: object | null = req; o; o = Object.getPrototypeOf(o)) {
    const d = Object.getOwnPropertyDescriptor(o, "signal");
    if (d) return d.get ? () => d.get?.call(req) : () => d.value;
  }
  return () => undefined;
}

/** A signal that never aborts: the closing of a far side CellB never closes. */
const NEVER = new AbortController().signal;

/**
 * `req`, a request a caller's call through a Fetcher delivers (`fetchThrough`), as one of the
 * Worker's entrypoints receives it: its signal its own by the Worker's flags (`calledWith`), which
 * also aborts once `closing` does.
 */
export const calledRequest = (
  req: Request,
  flags?: RequestSignalFlags,
  closing: AbortSignal = NEVER,
): Request => closingWith(req, closing, calledWith(flags));
