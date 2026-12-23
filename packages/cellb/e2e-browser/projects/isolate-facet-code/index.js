// An app whose code changes (statewalker/cellb.dev#646): a facet of a loaded class keeps its data,
// and its own facet's, when its class comes from another loaded Worker, or has another name, as
// on workerd. `/<version>/<class>/<facet>` starts that code on that facet and counts in both;
// `/reset` resets the object that starts them.
import { DurableObject } from "cloudflare:workers";

const code = (version, cls) => `
import { DurableObject } from "cloudflare:workers";
export class Inner extends DurableObject {
  bump() {
    const n = (this.ctx.storage.kv.get("n") ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    return n;
  }
}
export class ${cls} extends DurableObject {
  async bump() {
    const n = (this.ctx.storage.kv.get("n") ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    const inner = await this.ctx.facets.get("in/ner", () => ({ class: this.ctx.exports.Inner })).bump();
    return { version: "${version}", n, inner };
  }
}`;

export class Supervisor extends DurableObject {
  async fetch(request) {
    const [, version, cls, name] = new URL(request.url).pathname.split("/");
    if (version === "reset") this.ctx.abort("reset");
    const loaded = this.env.LOADER.get(`${version}-${cls}`, () => ({
      compatibilityDate: "2026-01-01",
      compatibilityFlags: ["enable_ctx_exports"],
      mainModule: "app.js",
      modules: { "app.js": code(version, cls) },
    })).getDurableObjectClass(cls);
    this.ctx.facets.abort(name, new Error("new code"));
    return Response.json(await this.ctx.facets.get(name, () => ({ class: loaded })).bump());
  }
}

export default {
  async fetch(request, env) {
    try {
      return await env.SUPERVISOR.getByName("s").fetch(request);
    } catch (e) {
      return new Response(String(e?.message ?? e));
    }
  },
};
