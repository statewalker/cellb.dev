// statewalker/cellb.dev#687: loaded Workers over their loader's memory limit, after workerd's
// src/workerd/server/tests/memory-limits (v1.20261217.1).
import { DurableObject } from "cloudflare:workers";

const LOADED = `
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
const MB = 2 ** 20;
let count = 0;
let retained;
const loops = {
  // As V8's optimizer leaves them: Node 24 could not stop the second.
  large() { const kept = []; for (;;) kept.push(new Array(200_000).fill(1.5)); },
  small() { const kept = []; for (;;) kept.push(new Array(1000).fill(1.5)); },
  objects() { const kept = []; for (;;) kept.push({ n: kept.length, s: "x" + kept.length }); },
  // Its table is one allocation of hundreds of MB as it grows.
  map() { const kept = new Map(); for (;;) kept.set(kept.size, {}); },
  buffers() { const kept = []; for (;;) kept.push(new Uint8Array(MB).fill(1)); },
};
export default class extends WorkerEntrypoint {
  count() { return ++count; }
  wait() { return new Promise(() => {}); }
  fill(how) { loops[how](); }
  retain(mb) { retained = new Uint8Array(mb * MB).fill(1); return mb; }
  temporary(mb) { return new Uint8Array(mb * MB).fill(1).length / MB; }
  held() { return (retained?.length ?? 0) / MB; }
  // About 2 GB of garbage, never more than 32 MB of it live.
  garbage() {
    let last;
    for (let i = 0; i < 64; i++) {
      last = [];
      for (let j = 0; j < 20; j++) last.push(new Array(200_000).fill(i + 0.5));
    }
    return last.length;
  }
  fetch() { loops.small(); }
}
export class Counter extends DurableObject {
  count = 0;
  async increment() {
    const stored = ((await this.ctx.storage.get("count")) ?? 0) + 1;
    await this.ctx.storage.put("count", stored);
    return [++this.count, stored];
  }
}
`;
const loaded = (loader, id, prefix = "") =>
  loader.get(id, () => ({
    compatibilityDate: "2026-04-01",
    mainModule: "w.js",
    modules: { "w.js": prefix + LOADED },
  }));
const settled = (p) =>
  p.then(
    (value) => value,
    (e) => `failed: ${e.message}`,
  );

export class Holder extends DurableObject {
  count = 0;
  async facets(how) {
    const worker = () => loaded(this.env.LOADER, "facets");
    const facet = () =>
      this.ctx.facets.get("loaded", () => ({ class: worker().getDurableObjectClass("Counter") }));
    const own = () => [++this.count];
    const before = [own(), await facet().increment(), await facet().increment()];
    const filled = await settled(worker().getEntrypoint().fill(how));
    return { before, filled, after: [own(), await facet().increment()] };
  }
}

const RUNS = {
  async fill(env, how) {
    const old = loaded(env.LOADER, "sandbox").getEntrypoint();
    const other = loaded(env.LOADER, "other").getEntrypoint();
    const counts = [await old.count(), await old.count()];
    await other.count();
    const waiting = settled(old.wait());
    const filled = await settled(old.fill(how));
    const fresh = await loaded(env.LOADER, "sandbox").getEntrypoint().count();
    return {
      counts,
      filled,
      waiting: await waiting,
      fresh,
      old: await settled(old.count()),
      other: await other.count(),
    };
  },
  async fetch(env) {
    return settled(loaded(env.LOADER, "fetch").getEntrypoint().fetch("http://x/"));
  },
  async load(env) {
    const once = env.LOADER.load({
      compatibilityDate: "2026-04-01",
      mainModule: "w.js",
      modules: { "w.js": LOADED },
    }).getEntrypoint();
    return [await settled(once.fill("small")), await settled(once.count())];
  },
  async retain(env) {
    const w = () => loaded(env.LOADER, "retain").getEntrypoint();
    await w().count();
    const kept = await settled(w().retain(40));
    const temporary = await settled(w().temporary(100));
    const garbage = await settled(w().garbage());
    const same = await w().count();
    return {
      kept,
      temporary,
      garbage,
      same,
      over: await settled(w().retain(100)),
      held: await w().held(),
      fresh: await w().count(),
    };
  },
  // Eight Workers at once, each making more garbage than its limit.
  async together(env) {
    const calls = Array.from({ length: 8 }, (_, i) =>
      settled(loaded(env.LOADER, `t${i}`).getEntrypoint().temporary(100)),
    );
    return Promise.all(calls);
  },
  async startup(env, how) {
    const prefix =
      how === "loop"
        ? "{ const kept = []; for (;;) kept.push(new Array(1000).fill(1.5)); }"
        : "globalThis.buffer = new Uint8Array(100 * 2 ** 20).fill(1);";
    const failed = await settled(loaded(env.LOADER, how, prefix).getEntrypoint().count());
    return [failed, await loaded(env.LOADER, how).getEntrypoint().count()];
  },
  async default(env) {
    const w = (loader) => loaded(loader, "d").getEntrypoint();
    return [await settled(w(env.DEFAULT).retain(100)), await settled(w(env.UNLIMITED).retain(100))];
  },
  facets: (env, how) => env.HOLDER.getByName("root").facets(how),
};

export default {
  async fetch(request, env) {
    const [, run, how] = new URL(request.url).pathname.split("/");
    return Response.json(await RUNS[run](env, how));
  },
};
