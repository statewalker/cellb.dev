// A facet of a loaded class, deleted: the next one of its name starts on empty storage, as
// workerd's ctx.facets.delete() leaves it. A browser's isolate keeps such facets in an OPFS pool
// of its own, which the host cannot remove files from (conformance's facets-api, in workerd's
// storage format).
import { DurableObject } from "cloudflare:workers";

const LOADED = `
import { DurableObject } from "cloudflare:workers";
export class Counter extends DurableObject {
  bump() {
    const n = (this.ctx.storage.kv.get("n") ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    return n;
  }
}`;

export class Supervisor extends DurableObject {
  facet() {
    const cls = this.env.LOADER.get("counter", () => ({
      compatibilityDate: "2026-01-01",
      mainModule: "app.js",
      modules: { "app.js": LOADED },
    })).getDurableObjectClass("Counter");
    return this.ctx.facets.get("c", () => ({ class: cls }));
  }
  async fetch() {
    const counts = [await this.facet().bump(), await this.facet().bump()];
    await this.ctx.facets.delete("c");
    counts.push(await this.facet().bump());
    return Response.json(counts);
  }
}

export default {
  fetch(request, env) {
    return env.SUPERVISOR.getByName("s").fetch(request);
  },
};
