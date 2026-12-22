import { type WorkerDispatch, workerDispatch } from "../core/dispatch-exceptions.js";
import type { LoadedEventScope } from "../core/handles.js";
import { inIoContext, newIoContext } from "../core/io-context.js";
import { rejectionScope, reportToStderr } from "../core/worker-rejections.js";
import {
  bindsAsyncLocalStorageSnapshot,
  type CompatConfig,
  dispatchExceptionPolicyOf,
} from "../project/compat-flags.js";

/**
 * A loaded Worker's own events in its loader's realm, by its own compatibility date and flags
 * (WorkerCode), not its loader's, as on workerd (statewalker/cellb.dev#600).
 */
export interface LoadedWorkerEvents {
  /**
   * Its listeners' exceptions, by its own `spec_compliant_dispatch_exceptions`: reported at its
   * own global scope, or propagated.
   */
  readonly dispatch: WorkerDispatch;
  /** Runs its module's evaluation: in no I/O context, its exceptions and rejections its own. */
  readonly evaluate: LoadedEventScope;
  /**
   * Runs one call into it, as workerd runs each: an event of its own, in an I/O context of its
   * own that binds AsyncLocalStorage functions by its own
   * `bind_asynclocalstorage_snapshot_to_request`.
   */
  readonly event: LoadedEventScope;
}

/** The events of loaded code whose date and flags are `own`, named `name` in the host's log. */
export function loadedWorkerEvents(own: CompatConfig, name: string): LoadedWorkerEvents {
  const dispatch = workerDispatch({ policy: dispatchExceptionPolicyOf(own), name });
  const rejections = rejectionScope(reportToStderr(name), dispatch);
  const bindsAsyncLocalStorage = bindsAsyncLocalStorageSnapshot(own);
  return {
    dispatch,
    evaluate: (fn) => rejections(() => inIoContext(undefined, fn)),
    event: (fn) =>
      rejections(() => inIoContext(newIoContext({ actor: false, bindsAsyncLocalStorage }), fn)),
  };
}
