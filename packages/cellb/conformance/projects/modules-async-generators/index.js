// What an async generator makes, how it runs, and the AsyncLocalStorage store its body sees
// (statewalker/cellb.dev#587): in a browser bundle, where `await` is lowered, as on workerd.
import { AsyncLocalStorage } from "node:async_hooks";

const als = new AsyncLocalStorage();

async function* numbers() {
  yield 1;
  await null;
  yield* [2, 3];
  yield* more();
  return "done";
}

async function* more() {
  yield await Promise.resolve(4);
}

class Source {
  name = "source";
  async *items() {
    yield this.name;
  }
}

const iterable = {
  async *[Symbol.asyncIterator]() {
    yield "x";
  },
};

const names = (o) => Reflect.ownKeys(o).map(String);

function shape(gen) {
  const proto = Object.getPrototypeOf(gen);
  const base = Object.getPrototypeOf(proto);
  return {
    tag: Object.prototype.toString.call(gen),
    string: String(gen),
    toStringTag: gen[Symbol.toStringTag],
    own: names(gen),
    protoTag: Object.prototype.toString.call(proto),
    protoOwn: names(proto),
    baseTag: base[Symbol.toStringTag],
    baseOwn: names(base).sort(),
    asyncIterator: gen[Symbol.asyncIterator]() === gen,
    methods: ["next", "return", "throw"].map((m) => [
      typeof gen[m],
      gen[m].name,
      gen[m].length,
      gen[m] === base[m],
    ]),
  };
}

async function drain(gen) {
  const out = [];
  for (;;) {
    const r = await gen.next();
    out.push(r);
    if (r.done) return out;
  }
}

const routes = {
  "/shape": () => ({
    function: shape(numbers()),
    method: shape(new Source().items()),
    symbol: shape(iterable[Symbol.asyncIterator]()),
  }),
  "/values": async () => {
    const early = numbers();
    const first = await early.next();
    const returned = await early.return("early");
    const after = await early.next();
    const failing = numbers();
    await failing.next();
    let thrown;
    try {
      await failing.throw(new Error("boom"));
    } catch (e) {
      thrown = e.message;
    }
    const each = [];
    for await (const v of numbers()) each.push(v);
    for await (const v of new Source().items()) each.push(v);
    for await (const v of iterable) each.push(v);
    return {
      drained: await drain(numbers()),
      early: [first, returned, after],
      thrown,
      afterThrow: await failing.next(),
      each,
    };
  },
  "/als": () =>
    als.run("outer", async () => {
      const seen = [];
      async function* body() {
        seen.push(["start", als.getStore()]);
        await null;
        seen.push(["after await", als.getStore()]);
        try {
          yield 1;
          yield 2;
        } finally {
          seen.push(["finally", als.getStore()]);
        }
      }
      for await (const v of body()) {
        seen.push(["got", v, als.getStore()]);
        break;
      }
      const inner = als.run("inner", () => body());
      seen.push(["made", als.getStore()]);
      await als.run("next", () => inner.next());
      await inner.return();
      return seen;
    }),
};

export default {
  async fetch(request) {
    const route = routes[new URL(request.url).pathname];
    if (!route) return new Response("not found", { status: 404 });
    try {
      return Response.json(await route());
    } catch (e) {
      return Response.json({ error: `${e?.name}: ${e?.message}` });
    }
  },
};
