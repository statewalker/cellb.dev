// The `on<type>` property of any event target, as workerd calls it (api/basics.c++,
// dispatchEventImpl): read once per dispatch, before the listeners run; called after the
// capturing listeners and before the others, with the global as `this` and the event alone; only
// a function (an object with `handleEvent` is not called); `true` cancels the event; what it
// throws is a listener's exception. The standard attributes (a WebSocket's, an AbortSignal's)
// keep their place among the listeners (statewalker/cellb.dev#598).

const thisOf = (self, target) =>
  self === globalThis ? "globalThis" : self === target ? "target" : typeof self;

const routes = {
  "/order"() {
    const t = new EventTarget();
    const order = [];
    t.addEventListener("foo", () => order.push("capture"), { capture: true });
    t.addEventListener("foo", () => order.push("A"));
    t.onfoo = function (e) {
      order.push(`on this=${thisOf(this, t)} args=${arguments.length} current=${e.currentTarget === t}`);
    };
    // Every listener sees the target and the phase (Node's own clears them after the first).
    t.addEventListener("foo", (e) =>
      order.push(`D current=${e.currentTarget === t} phase=${e.eventPhase}`),
    );
    t.dispatchEvent(new Event("foo"));
    // Another value next time, and none once it is null.
    t.onfoo = () => order.push("on again");
    t.dispatchEvent(new Event("foo"));
    t.onfoo = null;
    t.dispatchEvent(new Event("foo"));
    // Set before any listener.
    const u = new EventTarget();
    u.onbar = () => order.push("on first");
    u.addEventListener("bar", () => order.push("B"));
    u.dispatchEvent(new Event("bar"));
    return { order };
  },
  "/values"() {
    const out = {};
    const objectHandler = [];
    const a = new EventTarget();
    a.onfoo = { handleEvent: () => objectHandler.push("handleEvent") };
    a.dispatchEvent(new Event("foo"));
    out.objectHandler = objectHandler;
    let reads = 0;
    class Getter extends EventTarget {
      get onbar() {
        reads++;
        return () => {
          out.getter = "called";
        };
      }
    }
    new Getter().dispatchEvent(new Event("bar"));
    out.getterReads = reads;
    const b = new EventTarget();
    b.onbaz = () => true;
    out.dispatchResult = b.dispatchEvent(new Event("baz", { cancelable: true }));
    const c = new EventTarget();
    const later = [];
    c.onfoo = 5;
    c.dispatchEvent(new Event("foo"));
    c.onfoo = () => later.push("function now");
    c.dispatchEvent(new Event("foo"));
    out.later = later;
    // Read before the listeners run: one set by a capturing listener waits for the next dispatch.
    const d = new EventTarget();
    const during = [];
    d.addEventListener(
      "foo",
      () => {
        during.push("capture");
        d.onfoo = () => during.push("set in a capturing listener");
      },
      { capture: true },
    );
    d.dispatchEvent(new Event("foo"));
    d.dispatchEvent(new Event("foo"));
    out.during = during;
    const e = new EventTarget();
    const stopped = [];
    e.addEventListener(
      "foo",
      (event) => {
        stopped.push("capture");
        event.stopImmediatePropagation();
      },
      { capture: true },
    );
    e.onfoo = () => stopped.push("on");
    e.dispatchEvent(new Event("foo"));
    out.stopped = stopped;
    return out;
  },
  "/errors"() {
    const seen = [];
    const onError = (e) => seen.push(e.message);
    addEventListener("error", onError);
    try {
      const t = new EventTarget();
      t.onqux = () => {
        throw new Error("from onqux");
      };
      t.addEventListener("qux", () => seen.push("next listener ran"));
      t.dispatchEvent(new Event("qux"));
    } finally {
      removeEventListener("error", onError);
    }
    return { seen };
  },
  "/global"() {
    const seen = [];
    globalThis.onglob = function (e) {
      seen.push(`onglob ${e.type} this=${thisOf(this, undefined)}`);
    };
    addEventListener("glob", () => seen.push("listener"));
    try {
      dispatchEvent(new Event("glob"));
    } finally {
      globalThis.onglob = null;
    }
    dispatchEvent(new Event("glob"));
    return { seen };
  },
  "/onerror"() {
    // The global's `onerror` too: called with the `error` event alone.
    const seen = [];
    globalThis.onerror = function (e) {
      seen.push(`onerror args=${arguments.length} ${typeof e === "string" ? e : e.message}`);
    };
    try {
      reportError(new Error("reported"));
      const t = new EventTarget();
      t.addEventListener("foo", () => {
        throw new Error("from a listener");
      });
      t.dispatchEvent(new Event("foo"));
    } finally {
      globalThis.onerror = null;
    }
    return { seen };
  },
  async "/attributes"() {
    // The standard attributes keep the place where they were first set among the listeners.
    const out = {};
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    client.accept();
    const ws = [];
    server.addEventListener("message", () => ws.push("L1"));
    server.onmessage = () => ws.push("onmessage");
    server.addEventListener("message", () => ws.push("L2"));
    client.send("hi");
    await new Promise((r) => setTimeout(r, 20));
    out.webSocket = ws;
    const controller = new AbortController();
    const abort = [];
    controller.signal.addEventListener("abort", () => abort.push("L1"));
    controller.signal.onabort = () => abort.push("onabort");
    controller.signal.addEventListener("abort", () => abort.push("L2"));
    controller.abort();
    out.abort = abort;
    return out;
  },
};

export default {
  async fetch(request) {
    const route = routes[new URL(request.url).pathname];
    if (!route) return new Response("not found", { status: 404 });
    return Response.json(await route());
  },
};
