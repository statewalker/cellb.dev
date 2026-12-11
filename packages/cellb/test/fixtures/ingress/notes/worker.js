import { DurableObject } from "cloudflare:workers";

export class Notes extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    const n = (this.ctx.storage.kv.get("n") ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    return Response.json({ class: "Notes", name: this.ctx.id.name ?? null, path: url.pathname, n });
  }
}

export default {
  fetch: (request, env) => env.NOTES.getByName("notes").fetch(request),
};
