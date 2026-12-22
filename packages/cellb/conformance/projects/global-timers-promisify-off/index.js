// util.promisify(setTimeout): with enable_nodejs_global_timers the global setTimeout is
// node:timers', whose promisify.custom is timers/promises' setTimeout() (workerd's
// internal_timers_promises.ts); without it, workerd's own, which util.promisify() calls with a
// callback last (statewalker/cellb.dev#582).
import { promisify } from "node:util";

const outcome = (promise) =>
  promise.then(
    (value) => ({ value }),
    (e) => ({ name: e.name, code: e.code, message: e.message }),
  );

export default {
  async fetch() {
    const wait = promisify(setTimeout);
    const controller = new AbortController();
    const reason = new Error("stop");
    const later = outcome(wait(50, "late", { signal: controller.signal }));
    controller.abort(reason);
    return Response.json({
      custom: typeof setTimeout[promisify.custom],
      value: await outcome(wait(1, "v")),
      none: await outcome(wait()),
      textDelay: await outcome(wait("1", "v")),
      badOptions: await outcome(wait(1, "v", 5)),
      badSignal: await outcome(wait(1, "v", { signal: 1 })),
      badRef: await outcome(wait(1, "v", { ref: 1 })),
      aborted: await outcome(wait(1, "v", { signal: AbortSignal.abort(reason) })),
      abortedLater: await later,
      cause: await wait(1, "v", { signal: AbortSignal.abort(reason) }).catch((e) => e.cause === reason),
    });
  },
};
