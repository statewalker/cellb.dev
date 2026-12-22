// statewalker/cellb.dev#500: a supervisor swaps the code of its facet. It aborts the facet, then
// gets it again with a class of another code id: the facet runs the new class over the same
// SQLite, and a stub taken before the abort throws its reason.
import { DurableObject } from "cloudflare:workers";

const code = (version) => `
import { DurableObject } from "cloudflare:workers";
export class Counter extends DurableObject {
  bump() {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS n (v INTEGER)");
    this.ctx.storage.sql.exec("INSERT INTO n (v) VALUES (1)");
    const n = this.ctx.storage.sql.exec("SELECT COUNT(*) AS c FROM n").toArray()[0].c;
    return { version: ${JSON.stringify(version)}, n };
  }
}
`;

export class Holder extends DurableObject {
  #version = "v1";
  #stub;
  facet() {
    const id = `counter-${this.#version}`;
    const cls = this.env.LOADER.get(id, () => ({
      compatibilityDate: "2026-01-01",
      mainModule: "w.js",
      modules: { "w.js": code(this.#version) },
    })).getDurableObjectClass("Counter");
    return this.ctx.facets.get("counter", () => ({ class: cls }));
  }
  async bump() {
    this.#stub = this.facet();
    return this.#stub.bump();
  }
  /** Aborts the facet, then calls it on `version`'s code; and the stub taken before the abort. */
  async swap(version) {
    const old = this.#stub;
    this.ctx.facets.abort("counter", new Error("new code"));
    this.#version = version;
    const now = await this.bump();
    const before = await old.bump().then(
      () => "answered",
      (e) => e.message,
    );
    return { now, before };
  }
}

/** Holder's drop: aborts the facet, deletes it, and bumps it again. */
Holder.prototype.drop = async function () {
  this.ctx.facets.abort("counter");
  await this.ctx.facets.delete("counter");
  return this.bump();
};

export default {
  async fetch(request, env) {
    const h = env.HOLDER.getByName("h");
    const params = new URL(request.url).searchParams;
    const version = params.get("swap");
    if (params.get("drop")) return Response.json(await h.drop());
    return Response.json(version ? await h.swap(version) : await h.bump());
  },
};
