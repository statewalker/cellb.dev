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

const GONE = Symbol.for("cellb.clientGone");

/**
 * Told that the client of a request went away (`whenClientGone`): `abort` aborts the request's
 * signal, which the listener calls where the signal's listeners are to run (in the event's own
 * context, as workerd aborts it with a task of the event's IoContext).
 */
export type ClientGoneListener = (abort: () => void) => void;
type GoneHook = (listener: ClientGoneListener) => void;

/**
 * Lets the runtime hear that the client of `request` went away before its answer was complete
 * (`whenClientGone`) without making the request's signal, which a front-end makes the first time
 * it is read: `register` calls each listener once, when that happens, with what aborts the
 * signal, which it aborts itself after them.
 */
export function clientGoneWith<R extends Request>(request: R, register: GoneHook): R {
  Object.defineProperty(request, GONE, { value: register, configurable: true });
  return request;
}

/**
 * Calls `listener` once the client of `request` goes away before its answer is complete, as its
 * front-end tells (`clientGoneWith`), else when the request's own signal aborts, whatever the
 * Worker's `enable_request_signal` says (workerd's IoContext goes with its client all the same).
 */
export function whenClientGone(request: Request, listener: ClientGoneListener): void {
  const hook = (request as Request & { [GONE]?: GoneHook })[GONE];
  if (hook) {
    hook(listener);
    return;
  }
  let signal: AbortSignal | undefined;
  for (let o: object | null = request; o; o = Object.getPrototypeOf(o)) {
    const d = Object.getOwnPropertyDescriptor(o, "signal");
    if (d) {
      signal = (d.get ? d.get.call(request) : d.value) as AbortSignal | undefined;
      break;
    }
  }
  if (!signal) return;
  const told = () => listener(() => {});
  if (signal.aborted) told();
  else signal.addEventListener("abort", told, { once: true });
}

/**
 * What a front-end does when the client of its request goes away: tells each listener, with
 * `abort`, then aborts the signal (`abort` again, which does nothing the second time).
 */
export function tellClientGone(listeners: readonly ClientGoneListener[], abort: () => void): void {
  for (const listener of listeners) {
    try {
      listener(abort);
    } catch {}
  }
  abort();
}

/**
 * `request`, its signal aborting with workerd's reason (`clientDisconnected`) when `gone` aborts:
 * a transport's signal, which aborts when the caller abandons the exchange before it is over (a
 * page's fetch, through a ServiceWorker). It is made the first time it is read.
 */
export function disconnectsWith<R extends Request>(request: R, gone: AbortSignal): R {
  let controller: AbortController | undefined;
  const listeners: ClientGoneListener[] = [];
  const abort = () => controller?.abort(clientDisconnected());
  if (!gone.aborted)
    gone.addEventListener("abort", () => tellClientGone(listeners, abort), { once: true });
  // The runtime hears it too, signal or none (the event's work goes with it, core/event-work.ts).
  clientGoneWith(request, (listener) => {
    if (gone.aborted) listener(abort);
    else listeners.push(listener);
  });
  Object.defineProperty(request, "signal", {
    configurable: true,
    enumerable: false,
    get: () => {
      if (!controller) {
        controller = new AbortController();
        if (gone.aborted) abort();
      }
      return controller.signal;
    },
  });
  return request;
}
