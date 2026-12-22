// workerd's global timers (statewalker/cellb.dev#582): with enable_nodejs_global_timers they
// return node:timers' `Timeout` (src/node/internal/internal_timers.ts), whose
// `[Symbol.toPrimitive]()` is the timer's number; without it, numbers. Both forms clear.
const refusal = (f) => {
  try {
    f();
    return "accepted";
  } catch (e) {
    return { name: e.name, code: e.code, message: e.message, isTypeError: e instanceof TypeError };
  }
};
// A member's name, the well-known symbols by what they are (Node.js 22's `Symbol.dispose` has
// another description).
const name = (key) =>
  key === Symbol.dispose
    ? "@@dispose"
    : key === Symbol.toPrimitive
      ? "@@toPrimitive"
      : String(key);
const shape = (t) =>
  typeof t !== "object"
    ? { type: typeof t }
    : {
        type: "object",
        constructor: t.constructor.name,
        members: Reflect.ownKeys(Object.getPrototypeOf(t)).map(name),
        own: Reflect.ownKeys(t).map(String),
        json: JSON.stringify(t),
        number: typeof +t,
        asText: String(t) === String(+t),
        hasRef: t.hasRef(),
        unref: t.unref() === t,
        afterUnref: t.hasRef(),
        ref: t.ref() === t,
        afterRef: t.hasRef(),
      };
// Whether a timer `start` sets fired within a while: `stop` may cancel it. It is cleared after.
const fires = (start, stop = () => {}) =>
  new Promise((resolve) => {
    let fired = false;
    const handle = start(() => {
      fired = true;
    });
    stop(handle);
    setTimeout(() => {
      clearTimeout(handle);
      resolve(fired);
    }, 100);
  });

export default {
  async fetch() {
    const timeout = setTimeout(() => {}, 1000);
    const interval = setInterval(() => {}, 1000);
    const answer = {
      timeout: shape(timeout),
      interval: shape(interval),
      idsDiffer: +timeout !== +interval,
    };
    clearTimeout(timeout);
    clearInterval(interval);
    Object.assign(answer, {
      clearedByObject: await fires((f) => setTimeout(f, 20), (t) => clearTimeout(t)),
      clearedByNumber: await fires((f) => setTimeout(f, 20), (t) => clearTimeout(+t)),
      clearedByText: await fires((f) => setTimeout(f, 20), (t) => clearTimeout(String(+t))),
      intervalByClearTimeout: await fires((f) => setInterval(f, 20), (t) => clearTimeout(t)),
      timeoutByClearInterval: await fires((f) => setTimeout(f, 20), (t) => clearInterval(t)),
      closed: await fires((f) => setTimeout(f, 20), (t) => t.close?.()),
      kept: await fires((f) => setTimeout(f, 20)),
      // A delay as text, and one past 2^31-1 ms: node:timers' fires after 1 ms, workerd's own
      // waits it.
      textDelay: await fires((f) => setTimeout(f, "20")),
      longDelay: await fires((f) => setTimeout(f, 2 ** 31)),
      longInterval: await fires((f) => setInterval(f, 2 ** 31)),
      refreshed: await new Promise((resolve) => {
        const t = setTimeout(() => resolve({ fired: true, newNumber: before !== +t }), 20);
        const before = +t;
        t.refresh?.();
        if (!t.refresh) resolve({ fired: "no refresh", newNumber: false });
      }),
      thisValue: await new Promise((resolve) =>
        setTimeout(function () {
          resolve(this === globalThis);
        }, 1),
      ),
      args: await new Promise((resolve) => setTimeout((a, b) => resolve([a, b]), 1, "a", 2)),
      text: refusal(() => setTimeout("x", 1)),
      none: refusal(() => setTimeout()),
      object: refusal(() => setInterval({}, 1)),
      number: refusal(() => setTimeout(5, 1)),
      longText: refusal(() => setTimeout("a".repeat(40), 1)),
    });
    return Response.json(answer);
  },
};
