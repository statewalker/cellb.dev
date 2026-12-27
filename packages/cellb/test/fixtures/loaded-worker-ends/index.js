// statewalker/cellb.dev#686: loaded Workers whose threads end by themselves, out of memory or by
// `process.exit()`, beside one that keeps its state.
import { DurableObject } from "cloudflare:workers";

const LOADED = `
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
let calls = 0;
function fill() {
  // Large arrays: without a memory limit (#687), V8 often aborts the process first with smaller ones.
  const kept = [];
  for (;;) kept.push(new Array(200_000).fill(kept.length + 0.5));
}
export default class extends WorkerEntrypoint {
  ping() { return ++calls; }
  wait() { return new Promise(() => {}); }
  fill() { fill(); }
  exit() { process.exit(3); }
}
export class Counter extends DurableObject {
  bump() {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS n (v INTEGER)");
    this.ctx.storage.sql.exec("INSERT INTO n (v) VALUES (1)");
    return this.ctx.storage.sql.exec("SELECT COUNT(*) AS c FROM n").toArray()[0].c;
  }
  fill() { fill(); }
  exit() { process.exit(3); }
}
`;
const loaded = (env, id) =>
  env.LOADER.get(id, () => ({
    compatibilityDate: "2026-01-01",
    compatibilityFlags: ["nodejs_compat"],
    mainModule: "w.js",
    modules: { "w.js": LOADED },
  }));
const failure = (p) =>
  p.then(
    () => "answered",
    (e) => e.message,
  );

export class Holder extends DurableObject {
  #facet() {
    const cls = loaded(this.env, "facet").getDurableObjectClass("Counter");
    return this.ctx.facets.get("counter", () => ({ class: cls }));
  }
  async run(how) {
    const old = this.#facet();
    const before = await old.bump();
    const ended = await failure(old[how]());
    const stub = await failure(old.bump());
    const after = await this.#facet().bump();
    // A facet whose isolate ended is deleted with its data, and starts afresh.
    await failure(this.#facet()[how]());
    await this.ctx.facets.delete("counter");
    return { before, ended, stub, after, deleted: await this.#facet().bump() };
  }
}

export default {
  async fetch(request, env) {
    const params = new URL(request.url).searchParams;
    const how = params.get("how");
    if (params.has("facet")) return Response.json(await env.HOLDER.getByName(how).run(how));
    const other = loaded(env, "other").getEntrypoint();
    const entry = () => loaded(env, how).getEntrypoint();
    const out = {
      other: [await other.ping()],
      pings: [await entry().ping(), await entry().ping()],
    };
    const waiting = failure(entry().wait());
    out.ended = await failure(entry()[how]());
    out.inFlight = await waiting;
    out.pings.push(await entry().ping());
    out.other.push(await other.ping());
    return Response.json(out);
  },
};
