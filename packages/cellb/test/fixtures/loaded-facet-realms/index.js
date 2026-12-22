// statewalker/cellb.dev#563: loaded code switches one facet between a class of the host's realm
// and one of its own. Its facet `p` (class Parent, in the isolate) starts its facet `c` from the
// host's HostCounter (handed in through the loaded Worker's env, it runs in the host's realm), or
// from its own OwnCounter (it runs in the isolate), aborting `c` before each switch: the realm `c`
// ran in before lets its database go, so the next one opens it alone.
import { DurableObject } from "cloudflare:workers";

const bump = (ctx, by) => {
  ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS n (by TEXT)");
  ctx.storage.sql.exec("INSERT INTO n (by) VALUES (?)", by);
  return ctx.storage.sql
    .exec("SELECT by FROM n ORDER BY rowid")
    .toArray()
    .map((r) => r.by);
};

export class HostCounter extends DurableObject {
  bump() {
    return bump(this.ctx, "host");
  }
}

const parent = `
import { DurableObject } from "cloudflare:workers";
${bump.toString().replace(/^/, "const bump = ")};
export class OwnCounter extends DurableObject {
  bump() {
    return bump(this.ctx, "own");
  }
}
export class Parent extends DurableObject {
  #on;
  /** Bumps \`c\` on the host's class or on this code's own: switching aborts it first. */
  bump(on) {
    if (this.#on && this.#on !== on) this.ctx.facets.abort("c", new Error("switch"));
    this.#on = on;
    const cls = on === "own" ? this.ctx.exports.OwnCounter : this.env.HOST;
    return this.ctx.facets.get("c", () => ({ class: cls })).bump();
  }
  async drop() {
    this.ctx.facets.abort("c");
    await this.ctx.facets.delete("c");
    return [];
  }
}
`;

export class Holder extends DurableObject {
  parent() {
    const cls = this.env.LOADER.get("parent-v1", () => ({
      compatibilityDate: "2026-01-01",
      mainModule: "p.js",
      modules: { "p.js": parent },
      env: { HOST: this.ctx.exports.HostCounter },
    })).getDurableObjectClass("Parent");
    return this.ctx.facets.get("p", () => ({ class: cls }));
  }
  run(op) {
    return op === "drop" ? this.parent().drop() : this.parent().bump(op);
  }
}

export default {
  async fetch(request, env) {
    const op = new URL(request.url).searchParams.get("on");
    return Response.json(await env.HOLDER.getByName("h").run(op));
  },
};
