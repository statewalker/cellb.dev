// What a callback of node:timers' timers does when it throws. workerd's node:timers
// (src/node/internal/internal_timers.ts) runs `setTimeout`, `setInterval` and `setImmediate` on
// its global timers, whose exceptions IoContext::run logs as uncaught: the request goes on, an
// interval too. Imported as a default and as a namespace, and require()d (a CommonJS module).
import timers from "node:timers";
import * as timersNamespace from "node:timers";
import { requiredTimers } from "./required.cjs";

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
  async "/node-timers"() {
    const timeouts = [];
    const immediates = [];
    timers.setTimeout(() => {
      timeouts.push("timeout");
      throw new Error("node timeout boom");
    }, 0);
    timersNamespace.setImmediate(() => {
      immediates.push("immediate");
      throw new Error("node immediate boom");
    });
    timersNamespace.setTimeout((a, b) => timeouts.push(`args ${a} ${b}`), 0, 1, 2);
    requiredTimers().setTimeout(() => {
      timeouts.push("required timeout");
      throw new Error("required timeout boom");
    }, 0);
    let ticks = 0;
    await new Promise((resolve) => {
      const interval = timers.setInterval(() => {
        ticks++;
        if (ticks === 2) {
          timers.clearInterval(interval);
          setTimeout(resolve, 10);
        }
        throw new Error(`node interval ${ticks}`);
      }, 1);
    });
    const notFunction = attempt(() => timers.setTimeout(1));
    return { timeouts, immediates, ticks, notFunction };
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
