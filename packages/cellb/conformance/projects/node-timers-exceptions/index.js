// What a callback of nodejs_compat's timers does when it throws. workerd runs `setImmediate`
// (ServiceWorkerGlobalScope::setImmediate) as a 0 ms timer, whose exception IoContext::run logs as
// uncaught: the request goes on. `process.nextTick` is a `queueMicrotask()`
// (src/node/internal/internal_process.ts), whose exception is reported at the global, in the
// microtasks' order. node:timers' are in ../node-timers-module.
import nodeProcess from "node:process";
import * as shadow from "./shadow.js";

/** The global `error` events of the request running now. */
let reported = [];
addEventListener("error", (e) => {
  reported.push({ event: e.constructor.name, message: e.message, cancelable: e.cancelable });
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const attempt = (fn) => {
  try {
    return { result: String(fn()) };
  } catch (e) {
    return { thrown: String(e) };
  }
};

const routes = {
  // A tick's exception is reported and the next tick runs; ticks are microtasks, run in the order
  // they were queued with promise reactions and queueMicrotask() callbacks. A callback that is no
  // function throws when its tick runs.
  async "/next-tick"() {
    const calls = [];
    process.nextTick(() => {
      calls.push("tick");
      throw new Error("tick boom");
    });
    process.nextTick((a, b) => calls.push(`args ${a} ${b}`), 1, 2);
    const notFunction = attempt(() => process.nextTick(1));
    const none = attempt(() => process.nextTick());
    Promise.resolve().then(() => calls.push("promise"));
    queueMicrotask(() => calls.push("microtask"));
    process.nextTick(() => calls.push("tick 2"));
    await wait(20);
    return { calls, notFunction, none, same: nodeProcess.nextTick === process.nextTick };
  },
  // The global timers reached through the global object are the global ones: logged, an interval
  // goes on.
  async "/global-this-timer"() {
    const calls = [];
    globalThis.setTimeout(() => {
      calls.push("timeout");
      throw new Error("globalThis timeout boom");
    }, 0);
    let ticks = 0;
    await new Promise((resolve) => {
      const interval = self.setInterval(() => {
        ticks++;
        if (ticks === 2) {
          self.clearInterval(interval);
          setTimeout(resolve, 10);
        }
        throw new Error(`self interval ${ticks}`);
      }, 1);
    });
    return {
      calls,
      ticks,
      same: [
        globalThis.setTimeout === setTimeout,
        self.setInterval === setInterval,
        globalThis.clearTimeout === clearTimeout,
        self.clearInterval === clearInterval,
      ],
      shadowed: typeof shadow.setTimeout,
    };
  },
  // The global object's timers are its properties: one assigned is read back as assigned.
  async "/global-assign"() {
    const original = globalThis.setTimeout;
    const calls = [];
    globalThis.setTimeout = (fn, ms) => {
      calls.push("wrapped");
      return original(fn, ms);
    };
    const replaced = globalThis.setTimeout !== original;
    await new Promise((resolve) => globalThis.setTimeout(resolve, 1));
    globalThis.setTimeout = original;
    return { calls, replaced, restored: globalThis.setTimeout === original };
  },
  // nodejs_compat_v2's global `process` through the global object is the global one: its ticks'
  // exceptions are reported.
  async "/global-this-process"() {
    const calls = [];
    globalThis.process.nextTick(() => {
      calls.push("globalThis tick");
      throw new Error("globalThis tick boom");
    });
    self.process.nextTick((a) => calls.push(`self tick ${a}`), 1);
    await wait(20);
    return {
      calls,
      same: [globalThis.process === process, self.process === process],
      shadowed: shadow.nextTick === process.nextTick,
    };
  },
  // nodejs_compat_v2's global `setImmediate`: a timer, logged; a callback that is no function is
  // refused at once.
  async "/immediate"() {
    const calls = [];
    setImmediate(() => {
      calls.push("immediate");
      throw new Error("immediate boom");
    });
    setImmediate((a, b) => calls.push(`args ${a} ${b}`), 1, 2);
    const cleared = setImmediate(() => calls.push("cleared"));
    clearImmediate(cleared);
    globalThis.setImmediate(() => {
      calls.push("globalThis immediate");
      throw new Error("globalThis immediate boom");
    });
    const notFunction = attempt(() => setImmediate(1));
    await wait(20);
    return { calls, notFunction };
  },
  // workerd's `setImmediate` is a 0 ms timer: it runs after the 0 ms timers set before it, and
  // before those set after it.
  async "/order"() {
    const order = [];
    setTimeout(() => order.push("setTimeout 1"), 0);
    setImmediate(() => order.push("setImmediate"));
    setTimeout(() => order.push("setTimeout 2"), 0);
    await wait(20);
    return { order };
  },
};

export default {
  async fetch(request) {
    const route = routes[new URL(request.url).pathname];
    if (!route) return new Response("no such route", { status: 404 });
    reported = [];
    const answer = await route();
    return Response.json({ ...answer, reported });
  },
};
