import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { expect, it } from "vitest";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";

// `isolates(id)` (statewalker/cellb.dev#700): the host says which loaded Workers run in an isolate;
// the others run in its realm, their classes too. Tried on Node, whose isolates are worker threads:
// a browser host passes the same option.

const PROJECT = `import { DurableObject } from "cloudflare:workers";
const code = (js) => () => ({ compatibilityDate: "2026-01-01", mainModule: "m.js", modules: { "m.js": js } });
const OWN = \`import { DurableObject } from "cloudflare:workers";
export class Counter extends DurableObject {
  inc() {
    this.ctx.storage.sql.exec("create table if not exists n (x)");
    this.ctx.storage.sql.exec("insert into n values (1)");
    return [this.ctx.storage.sql.exec("select count(*) c from n").one().c, globalThis.__host ?? null];
  }
}
export default { fetch: () => new Response(String(globalThis.__host ?? null)) };\`;
const GIVEN = \`export default { fetch(req) {
  if (new URL(req.url).pathname === "/loop") while (true) {}
  return new Response(String(globalThis.__host ?? null));
} }\`;
export class Host extends DurableObject {
  facet() {
    const its = this.env.LOADER.get("own", code(OWN));
    return this.ctx.facets.get("f", () => ({ class: its.getDurableObjectClass("Counter") })).inc();
  }
}
export default {
  async fetch(req, env) {
    globalThis.__host = "host";
    const own = env.LOADER.get("own", code(OWN)).getEntrypoint();
    const given = env.LOADER.get("given", code(GIVEN));
    const text = async (of) => (await of.fetch("http://x/")).text();
    const realms = [await text(own), await text(given.getEntrypoint())];
    const facet = () => env.HOST.getByName("a").facet();
    const before = await facet();
    const loop = given.getEntrypoint().fetch("http://x/loop").then(() => "answered", () => "ended");
    await new Promise((r) => setTimeout(r, 100));
    const during = await facet();
    given.dispose();
    return Response.json({ realms, before, during, loop: await loop });
  },
};`;

it("isolates the loaded Workers the host names, and runs the others in its realm", async () => {
  const dir = mkdtempSync(join(tmpdir(), "p700-"));
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "s",
      main: "index.js",
      compatibility_date: "2026-01-01",
      worker_loaders: [{ binding: "LOADER" }],
      durable_objects: { bindings: [{ name: "HOST", class_name: "Host" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Host"] }],
    }),
  );
  writeFileSync(join(dir, "index.js"), PROJECT);
  const { runtime } = await loadNodeProject(dir, {
    openSql: nodeSqliteOpener(),
    files: new MemFilesApi(),
    isolates: (id) => id !== "own",
  });
  try {
    expect(await (await runtime.fetch(new Request("http://s/"))).json()).toEqual({
      realms: ["host", "null"],
      before: [1, "host"],
      during: [2, "host"],
      loop: "ended",
    });
  } finally {
    delete (globalThis as { __host?: string }).__host;
    await runtime.close();
  }
});
