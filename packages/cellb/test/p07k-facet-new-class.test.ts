import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createCellRuntime, DurableObject } from "../src/index.js";
import { loadProject, nodeSqliteOpener } from "../src/node.js";

// statewalker/cellb.dev#500: after `facets.abort(name)`, a later `get(name, start)` starts the
// facet again from `start`, so it may run another class; its SQLite stays (as workerd and
// Cloudflare: "a later get() can restart the facet with a different class"). Stubs taken before
// the abort throw its reason.
const built: string[] = [];
class One extends DurableObject {
  constructor(ctx: any, env: any) {
    super(ctx, env);
    built.push(new.target.name);
  }
  async who() {
    const n = ((await this.ctx.storage.get<number>("n")) ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    return { class: "One", n };
  }
}
class Two extends One {
  override async who() {
    return { ...(await super.who()), class: "Two" };
  }
}
class Parent extends DurableObject {
  #cls = "One";
  #stub: any;
  async who() {
    const cls = (this.ctx as any).exports[this.#cls];
    this.#stub = this.ctx.facets.get("c", () => ({ class: cls }));
    return this.#stub.who();
  }
  async swap(cls: string) {
    const old = this.#stub;
    this.ctx.facets.abort("c", new Error("new code"));
    this.#cls = cls;
    const now = await this.who();
    const before = await old.who().then(
      () => "answered",
      (e: Error) => e.message,
    );
    return { now, before };
  }
}

describe("P07k a facet aborted and got again runs the new class over the same database", () => {
  it("the Worker's own classes", async () => {
    const rt = createCellRuntime({
      worker: { Parent, One, Two, default: {} },
      durableObjects: { P: { className: "Parent" } },
      openSql: nodeSqliteOpener(),
    });
    const p = (rt.env.P as any).getByName("p");
    built.length = 0;
    expect(await p.who()).toEqual({ class: "One", n: 1 });
    expect(await p.swap("Two")).toEqual({ now: { class: "Two", n: 2 }, before: "new code" });
    expect(await p.swap("One")).toEqual({ now: { class: "One", n: 3 }, before: "new code" });
    // after an abort only the next class is built: the old one is not constructed again
    expect(built).toEqual(["One", "Two", "One"]);
  });

  // each code id runs in an isolate of its own (a worker thread): the facet's database is a file
  // of the data directory, which the old isolate lets go before the new one opens it
  it("classes of loaded code (each code id in its isolate): no lock on the database", async () => {
    const data = mkdtempSync(join(tmpdir(), "facet-swap-"));
    const loaded = await loadProject(join(__dirname, "fixtures/loaded-facet-swap"), { data });
    const get = async (q = "") => (await loaded.fetch(new Request(`http://x/${q}`))).json();
    try {
      expect(await get()).toEqual({ version: "v1", n: 1 });
      expect(await get("?swap=v2")).toEqual({
        now: { version: "v2", n: 2 },
        before: "new code",
      });
      expect(await get("?swap=v3")).toEqual({
        now: { version: "v3", n: 3 },
        before: "new code",
      });
      expect(await get()).toEqual({ version: "v3", n: 4 });
      // aborted and got again on the same code: a fresh instance, the same database
      expect(await get("?swap=v3")).toEqual({
        now: { version: "v3", n: 5 },
        before: "new code",
      });
      // aborted, then deleted: the isolate's database is deleted too
      expect(await get("?drop=1")).toEqual({ version: "v3", n: 1 });
    } finally {
      await loaded.close();
    }
  }, 60_000);

  // statewalker/cellb.dev#563: loaded code switches its facet between a class of the host's
  // realm (it runs in the host) and its own (it runs in the isolate): the realm the facet ran in
  // before lets its database go, so one host holds it, and after a delete either realm starts it
  // on a new database
  it("loaded code moving a facet between the host's class and its own: one database", async () => {
    const data = mkdtempSync(join(tmpdir(), "facet-realms-"));
    const loaded = await loadProject(join(__dirname, "fixtures/loaded-facet-realms"), { data });
    const on = async (q: string) => (await loaded.fetch(new Request(`http://x/?on=${q}`))).json();
    try {
      expect(await on("host")).toEqual(["host"]);
      expect(await on("own")).toEqual(["host", "own"]);
      expect(await on("host")).toEqual(["host", "own", "host"]);
      expect(await on("own")).toEqual(["host", "own", "host", "own"]);
      expect(await on("drop")).toEqual([]);
      expect(await on("host")).toEqual(["host"]);
      expect(await on("own")).toEqual(["host", "own"]);
    } finally {
      await loaded.close();
    }
  }, 60_000);
});
