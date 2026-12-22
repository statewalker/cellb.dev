/**
 * A stateless event's work, as workerd tears it down with the event's IoContext
 * (io/worker-entrypoint.c++, io/io-context.c++'s `cancelPendingWork`): once the event is over and
 * its `waitUntil()` work is done (workerd serve waits for that as long as it takes), the timers
 * its Worker code set are cleared and its subrequests are cancelled, the far side of one seeing
 * its client go away. Nothing of it runs after that: a promise Worker code waits on for one of
 * them never settles, and a timer it sets or a subrequest it starts then never runs.
 *
 * For CellB an event is over when its client goes away before its answer is complete (`endEvent`,
 * statewalker/cellb.dev#547). workerd also tears an event down once its answer is complete and
 * its `waitUntil()` work is done, which CellB does not (docs/gaps.md). A Durable Object's events
 * run in the object's own context, which no request's end tears down (an actor's IoContext is
 * shared by its requests), and so does code CellB cannot place (`currentIoContext()` unknown).
 *
 * The state is the context's own (under a registered symbol), so that the copy of this module a
 * Worker bundle carries works on the host's.
 */
import { clientDisconnected } from "../ws/request-signal.js";
import { currentIoContext, type IoContext } from "./io-context.js";

/** A stateless event, as Worker code's timers and subrequests see it (`currentEvent`). */
export interface StatelessEvent {
  /** Torn down: nothing of it runs any more. */
  readonly down: boolean;
}

interface EventWork extends StatelessEvent {
  down: boolean;
  /** Over: torn down once `pending` is 0. */
  over: boolean;
  /** Its `waitUntil()` promises not settled yet. */
  pending: number;
  /** What its teardown stops (its timers). */
  readonly stops: Set<() => void>;
  /** Aborts when it is torn down: its subrequests' signal (`cancelSignalOf`). */
  controller?: AbortController;
}

const WORK = Symbol.for("cellb.eventWork");

function workOf(context: IoContext | undefined): EventWork | undefined {
  if (!context || context.actor) return undefined;
  const holder = context as IoContext & { [WORK]?: EventWork };
  let work = holder[WORK];
  if (!work) {
    work = { down: false, over: false, pending: 0, stops: new Set() };
    Object.defineProperty(holder, WORK, { value: work });
  }
  return work;
}

/** The stateless event code runs in now (none: a Durable Object's, a top level, or unknown). */
export function currentEvent(): StatelessEvent | undefined {
  return workOf(currentIoContext());
}

/**
 * Counts `p` as `waitUntil()` work of the stateless event code runs in now, which its teardown
 * waits for (workerd's `addWaitUntil` on the current IoContext, for `ctx.waitUntil` and the
 * `waitUntil` of `cloudflare:workers` alike).
 */
export function eventWaitUntil(p: Promise<unknown>): void {
  const work = workOf(currentIoContext());
  if (!work || work.down) return;
  work.pending++;
  const done = () => {
    work.pending--;
    if (work.over) checkLater(work);
  };
  Promise.resolve(p).then(done, done);
}

/**
 * The event of `context` is over (its client went away before its answer): it is torn down once
 * its `waitUntil()` work is done. Looked at after this turn, as workerd's drain looks once the
 * task that aborted the request's signal ran, so what the abort's listeners add counts.
 */
export function endEvent(context: IoContext): void {
  const work = workOf(context);
  if (!work || work.over) return;
  work.over = true;
  checkLater(work);
}

function checkLater(work: EventWork): void {
  globalThis.setTimeout(() => {
    if (work.over && !work.down && work.pending === 0) tearDown(work);
  }, 0);
}

function tearDown(work: EventWork): void {
  work.down = true;
  const stops = [...work.stops];
  work.stops.clear();
  for (const stop of stops) {
    try {
      stop();
    } catch {}
  }
  work.controller?.abort(clientDisconnected());
}

/**
 * Calls `stop` when `event` is torn down (a timer's clear); the function returned forgets it (the
 * timer fired, or was cleared).
 */
export function stopWith(event: StatelessEvent, stop: () => void): () => void {
  const stops = (event as EventWork).stops;
  stops.add(stop);
  return () => void stops.delete(stop);
}

/**
 * A signal that aborts when `event` is torn down, with workerd's reason for the far side of a
 * subrequest (`The client has disconnected`).
 */
export function cancelSignalOf(event: StatelessEvent): AbortSignal {
  const work = event as EventWork;
  work.controller ??= new AbortController();
  if (work.down && !work.controller.signal.aborted) work.controller.abort(clientDisconnected());
  return work.controller.signal;
}

/**
 * `p`, as Worker code waits for it in `event`: settled as `p` settles, unless `event` is torn
 * down first; then it never settles, and `drop` gets what `p` gave (an answer nobody reads).
 */
export function unlessTornDown<T>(
  event: StatelessEvent | undefined,
  p: Promise<T>,
  drop?: (value: T) => void,
): Promise<T> {
  if (!event) return p;
  return new Promise<T>((resolve, reject) => {
    p.then(
      (value) => (event.down ? drop?.(value) : resolve(value)),
      (error) => {
        if (!event.down) reject(error);
      },
    );
  });
}

/** What Worker code waits for that a torn-down event never gives. */
export const never = <T>(): Promise<T> => new Promise<T>(() => {});
