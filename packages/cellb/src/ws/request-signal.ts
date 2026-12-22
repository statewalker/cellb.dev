/**
 * An incoming request's `signal`, as workerd gives it (io/worker-entrypoint.c++, api/http.c++):
 *
 * - With `enable_request_signal` (on from compatibility date 2026-11-17, off with
 *   `disable_request_signal`) it aborts when the request's client goes away before its answer is
 *   complete, with `AbortError: The client has disconnected` (`clientDisconnected`). A front-end
 *   tells the runtime through the request's own signal (`cellb serve` aborts it when the
 *   connection closes first). Without the flag it never aborts so.
 * - Without `request_signal_passthrough` (by flag only), a subrequest made with it does not take
 *   it: `fetch(request)`, `fetch(url, { signal: request.signal })`, a copy's
 *   (`new Request(request)`, which keeps it) and a stub's `fetch` (workerd's
 *   `IGNORE_FOR_SUBREQUESTS`). With the flag they do.
 *
 * A request a Worker's entrypoint receives through a Fetcher (a Durable Object's stub,
 * `ctx.exports`, a service binding) gets its signal by the same flags, the Worker's own: workerd
 * gives every request an entrypoint receives one (worker-entrypoint.c++). It aborts with workerd's
 * reason once the caller gives up on the call before it is over (core/closing-signal.ts's
 * `calledRequest`, over ws/workers-fetch.ts's call signal).
 *
 * CellB's runtime also aborts it when the runtime closes (core/closing-signal.ts's `closingWith`),
 * so a long poll ends instead of running into a closed database.
 *
 * The marks are kept in one registry per realm (a global symbol's), whichever copy of this
 * module sets them.
 */

const IGNORED = Symbol.for("cellb.ignoredForSubrequests");
const realm = globalThis as { [IGNORED]?: WeakSet<AbortSignal> };
if (!realm[IGNORED]) realm[IGNORED] = new WeakSet();
const ignored = realm[IGNORED];

/**
 * A Worker's flags for the signal of the requests it receives: `enable_request_signal` (`enabled`)
 * and `request_signal_passthrough` (`passthrough`).
 */
export interface RequestSignalFlags {
  enabled?: boolean;
  passthrough?: boolean;
}

const NEVER = Symbol.for("cellb.neverAbortingSignals");
const neverRealm = globalThis as { [NEVER]?: WeakSet<AbortSignal> };
if (!neverRealm[NEVER]) neverRealm[NEVER] = new WeakSet();
const never = neverRealm[NEVER];

/**
 * Marks `signal` as a request's own that workerd's Request holds as never aborting (its
 * `thisSignal`, `AbortSignal::Flag::NEVER_ABORTS`): the signal of a request made without one, and
 * an incoming request's without `enable_request_signal`. A copy or a clone of the request does not
 * take it (`Request::getSignal()` gives none), though a request given it in its init holds it.
 */
export function markNeverAborts<S extends AbortSignal>(signal: S): S {
  never.add(signal);
  return signal;
}

/** Whether `signal` is one a request holds as never aborting (`markNeverAborts`). */
export const neverAborts = (signal: AbortSignal): boolean => never.has(signal);

/** workerd's reason for the abort when the client goes away (`DOMAbortError`, DISCONNECTED). */
export const clientDisconnected = (): DOMException =>
  new DOMException("The client has disconnected", "AbortError");

/** Marks `signal` as one a subrequest does not take (workerd's `IGNORE_FOR_SUBREQUESTS`). */
export function ignoreForSubrequests<S extends AbortSignal>(signal: S): S {
  ignored.add(signal);
  return signal;
}

/** Whether `signal` is one a subrequest does not take. */
export const ignoredForSubrequests = (signal: unknown): boolean =>
  typeof signal === "object" && signal !== null && ignored.has(signal as AbortSignal);

/**
 * The signal a request made from `input` and `init` takes, where it differs from the one the
 * host's Request would take: `null` drops one a subrequest does not take (`subrequest`); the
 * signal of `input` as Worker code reads it, where the host's Request would take its own (a
 * request whose `signal` CellB set, `closingWith`). `undefined`: the host's choice is right.
 */
export function signalFor(
  input: unknown,
  init: RequestInit | null | undefined,
  subrequest: boolean,
): AbortSignal | null | undefined {
  const given = init !== null && typeof init === "object" ? init.signal : undefined;
  if (given !== undefined) return subrequest && ignoredForSubrequests(given) ? null : undefined;
  if (!(input instanceof Request)) return undefined;
  const signal = input.signal;
  if (subrequest && ignoredForSubrequests(signal)) return null;
  // The host's Request takes its own signal, not the one CellB set on this request.
  return Object.getOwnPropertyDescriptor(input, "signal") ? signal : undefined;
}

/** Whether a request made from `input` and `init` takes a signal a subrequest does not take. */
export function takesIgnoredSignal(input: unknown, init: RequestInit | null | undefined): boolean {
  const given = init !== null && typeof init === "object" ? init.signal : undefined;
  if (given !== undefined) return ignoredForSubrequests(given);
  return input instanceof Request && ignoredForSubrequests(input.signal);
}

/**
 * `request`, its signal aborting with workerd's reason (`clientDisconnected`) when `gone` aborts:
 * a transport's signal, which aborts when the caller abandons the exchange before it is over (a
 * page's fetch, through a ServiceWorker). It is made the first time it is read.
 */
export function disconnectsWith<R extends Request>(request: R, gone: AbortSignal): R {
  let signal: AbortSignal | undefined;
  Object.defineProperty(request, "signal", {
    configurable: true,
    enumerable: false,
    get: () => {
      if (!signal) {
        const controller = new AbortController();
        const abort = () => controller.abort(clientDisconnected());
        if (gone.aborted) abort();
        else gone.addEventListener("abort", abort, { once: true });
        signal = controller.signal;
      }
      return signal;
    },
  });
  return request;
}
