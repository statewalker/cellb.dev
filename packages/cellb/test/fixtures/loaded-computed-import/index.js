// Loaded code that imports `cloudflare:workers` by a computed specifier (code that also runs
// where that module does not exist does so): it gets the loaded Worker's own module, its `env`
// included, as on workerd. Called as a Worker's entrypoint and as a facet's class.
import { DurableObject } from "cloudflare:workers";

const code = `
import { DurableObject } from "cloudflare:workers";
const envOf = async () => {
  const specifier = ["cloudflare", "workers"].join(":");
  const m = await import(specifier);
  return { names: Object.keys(m.env).sort(), tag: m.env.TAG, classes: m.DurableObject === DurableObject };
};
export class Facet extends DurableObject {
  probe() { return envOf(); }
}
export default { async fetch() { return Response.json(await envOf()); } };
`;

const worker = (env) =>
  env.LOADER.get("computed", () => ({
    compatibilityDate: "2026-01-01",
    mainModule: "w.js",
    modules: { "w.js": code },
    env: { TAG: "loaded" },
  }));

export class Holder extends DurableObject {
  facet() {
    const cls = worker(this.env).getDurableObjectClass("Facet");
    return this.ctx.facets.get("f", () => ({ class: cls })).probe();
  }
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === "/facet")
      return Response.json(await env.HOLDER.getByName("h").facet());
    return worker(env).getEntrypoint().fetch("http://x/");
  },
};
