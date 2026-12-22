// What an exception thrown by an event listener does: workerd's spec_compliant_dispatch_exceptions
// (on from 2026-09-15) reports it as the global's `error` event and goes on with the other
// listeners; without it the first exception ends the dispatch and propagates.

/** The global `error` events of the request running now. */
let reported = [];
addEventListener("error", (e) => {
  reported.push({
    event: e.constructor.name,
    message: e.message,
    error: String(e.error),
    cancelable: e.cancelable,
  });
});
let rejected = [];
addEventListener("unhandledrejection", (e) => {
  rejected.push(String(e.reason));
  e.preventDefault();
});

const settled = (ms = 1000, ...targets) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    for (const [target, type] of targets)
      target.addEventListener(type, () => {
        clearTimeout(timer);
        setTimeout(resolve, 10);
      });
  });

const attempt = (fn) => {
  try {
    return { result: fn() };
  } catch (e) {
    return { thrown: String(e) };
  }
};

function targetRoute() {
  const calls = [];
  const t = new EventTarget();
  t.addEventListener("x", () => {
    calls.push("a");
    throw new Error("boom a");
  });
  t.addEventListener("x", () => calls.push("b"));
  t.addEventListener("x", {
    handleEvent() {
      calls.push("handleEvent");
      throw new TypeError("boom c");
    },
  });
  t.addEventListener("x", () => calls.push("d"));
  const x = attempt(() => t.dispatchEvent(new Event("x", { cancelable: true })));
  // A listener returning true cancels the event, as preventDefault().
  t.addEventListener("y", () => true);
  const y = t.dispatchEvent(new Event("y", { cancelable: true }));
  return { calls, x, y };
}

function globalRoute() {
  const calls = [];
  const listener = () => {
    calls.push("g");
    throw new Error("global listener");
  };
  const other = () => calls.push("h");
  addEventListener("custom", listener);
  addEventListener("custom", other);
  const x = attempt(() => dispatchEvent(new Event("custom")));
  removeEventListener("custom", listener);
  const again = attempt(() => dispatchEvent(new Event("custom")));
  removeEventListener("custom", other);
  return { calls, x, again };
}

function abortRoute() {
  const calls = [];
  const c = new AbortController();
  c.signal.addEventListener("abort", () => {
    calls.push("a");
    throw new Error("abort a");
  });
  c.signal.addEventListener("abort", () => calls.push("b"));
  c.signal.onabort = () => {
    calls.push("onabort");
    throw new Error("onabort");
  };
  const any = AbortSignal.any([c.signal]);
  any.addEventListener("abort", () => calls.push("any"));
  const x = attempt(() => c.abort("why"));
  return { calls, x, aborted: [c.signal.aborted, any.aborted] };
}

async function timeoutRoute() {
  const calls = [];
  const s = AbortSignal.timeout(1);
  s.addEventListener("abort", () => {
    calls.push("t1");
    throw new Error("timeout listener");
  });
  s.addEventListener("abort", () => calls.push("t2"));
  await settled(1000, [s, "abort"]);
  return { calls, aborted: s.aborted };
}

async function pairMessageRoute() {
  const server = [];
  const client = [];
  const [c, s] = Object.values(new WebSocketPair());
  s.accept();
  c.accept();
  s.addEventListener("message", (e) => {
    server.push(`message ${e.data}`);
    throw new Error("message listener");
  });
  s.addEventListener("message", (e) => server.push(`second ${e.data}`));
  s.addEventListener("error", (e) => server.push(`error ${e.constructor.name}: ${e.message} (${e.error})`));
  s.addEventListener("close", (e) => server.push(`close ${e.code}`));
  c.addEventListener("close", (e) => client.push(`close ${e.code} ${e.reason} ${e.wasClean}`));
  c.send("one");
  await settled(1000, [c, "close"]);
  const sends = [attempt(() => s.send("after")), attempt(() => c.send("after"))];
  return {
    server,
    client,
    readyState: [s.readyState, c.readyState],
    sends,
    buffered: [s.bufferedAmount, c.bufferedAmount],
  };
}

async function pairCloseRoute() {
  const server = [];
  const client = [];
  const [c, s] = Object.values(new WebSocketPair());
  s.accept();
  c.accept();
  s.addEventListener("close", (e) => {
    server.push(`close ${e.code} ${e.reason}`);
    throw new Error("close listener");
  });
  s.addEventListener("close", (e) => server.push(`second close ${e.code}`));
  s.addEventListener("error", (e) => server.push(`error ${e.constructor.name}: ${e.message} (${e.error})`));
  c.addEventListener("close", (e) => client.push(`close ${e.code} ${e.reason} ${e.wasClean}`));
  c.close(1000, "bye");
  await settled(1000, [c, "close"]);
  await new Promise((r) => setTimeout(r, 20));
  return { server, client, readyState: [s.readyState, c.readyState] };
}

async function portRoute() {
  const calls = [];
  const { port1, port2 } = new MessageChannel();
  port1.addEventListener("message", (e) => {
    calls.push(`message ${String(e.data)}`);
    if (e.data === "hi") throw new Error("port listener");
  });
  port1.addEventListener("message", (e) => calls.push(`second ${String(e.data)}`));
  port1.addEventListener("messageerror", (e) => calls.push(`messageerror ${String(e.data)}`));
  port1.start();
  port2.postMessage("hi");
  await new Promise((r) => setTimeout(r, 50));
  port1.close();
  return { calls };
}

async function asyncRoute() {
  const calls = [];
  const t = new EventTarget();
  t.addEventListener("x", async () => {
    calls.push("async");
    throw new Error("async listener");
  });
  t.addEventListener("x", () => calls.push("after"));
  const x = attempt(() => t.dispatchEvent(new Event("x")));
  await new Promise((r) => setTimeout(r, 50));
  return { calls, x };
}

function reportRoute() {
  return { type: typeof reportError, x: attempt(() => reportError(new RangeError("reported"))) };
}

// A queueMicrotask() callback's exception: workerd reports it (ServiceWorkerGlobalScope's
// reportError, the global's `error` event) and runs the next task (statewalker/cellb.dev#594).
async function microtaskRoute() {
  const calls = [];
  queueMicrotask(() => {
    calls.push("m1");
    throw new Error("microtask");
  });
  queueMicrotask(() => calls.push("m2"));
  const notFunction = attempt(() => queueMicrotask(1));
  const none = attempt(() => queueMicrotask());
  await new Promise((r) => setTimeout(r, 10));
  return { type: typeof queueMicrotask, calls, notFunction, none };
}

// A timer callback's exception: workerd logs it (IoContext::run) and goes on, an interval
// rescheduled; the request still answers (statewalker/cellb.dev#594).
async function timerRoute() {
  const calls = [];
  setTimeout(() => {
    calls.push("timeout");
    throw new Error("timeout callback");
  }, 0);
  let ticks = 0;
  await new Promise((resolve) => {
    const interval = setInterval(() => {
      ticks++;
      if (ticks === 3) {
        clearInterval(interval);
        setTimeout(resolve, 10);
      }
      throw new Error(`interval ${ticks}`);
    }, 1);
  });
  return { calls, ticks };
}

const routes = {
  "/target": targetRoute,
  "/global": globalRoute,
  "/abort": abortRoute,
  "/timeout": timeoutRoute,
  "/pair-message": pairMessageRoute,
  "/pair-close": pairCloseRoute,
  "/port": portRoute,
  "/async": asyncRoute,
  "/report": reportRoute,
  "/microtask": microtaskRoute,
  "/timer": timerRoute,
};

export default {
  async fetch(request) {
    const route = routes[new URL(request.url).pathname];
    if (!route) return new Response("not found", { status: 404 });
    reported = [];
    rejected = [];
    const answer = await route();
    return Response.json({ ...answer, reported, rejected });
  },
};
