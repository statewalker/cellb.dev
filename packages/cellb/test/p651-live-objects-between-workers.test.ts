import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFragmentHost, type FragmentHost, loadProject } from "@statewalker/cellb/node";
import { afterEach, describe, expect, test } from "vitest";

// statewalker/cellb.dev#651: Workers of one runtime pass live objects to each other through their
// service bindings, as on workerd, and a stub kept in storage reaches the Worker that made it.
// Cloudflare OS binds its connectors this way: a connector's `createAccount()` returns a
// `ctx.exports` stub, which the backend's object stores. Every answer in one runtime is what
// workerd 2026-12-17 gives for the same two Workers as services of one `workerd serve`.

const VENDOR = `
import { DurableObject, RpcTarget, WorkerEntrypoint, restore } from "cloudflare:workers";

class Session extends RpcTarget {
  constructor(name) { super(); this.name = name; }
  hello(to) { return this.name + " greets " + to; }
}
export class Account extends WorkerEntrypoint {
  who() { return this.env.LABEL + ":" + this.ctx.props.id; }
  async call() { return this.ctx.props.callback.who(); }
}
export class Counter extends DurableObject {
  bump() {
    const n = (this.ctx.storage.kv.get("n") ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    return this.env.LABEL + ":" + this.ctx.props?.id + ":" + n;
  }
  // As a facet of another Worker's object: its own Worker's exports, and stubs kept by it.
  async own() {
    const kept = await this.ctx.storage.get("account");
    if (!kept) await this.ctx.storage.put("account", this.ctx.exports.Account({ props: { id: "facet" } }));
    const inner = this.ctx.facets.get("inner", () => ({ class: this.ctx.exports.Counter({ props: { id: "in" } }) }));
    return [
      await (await this.ctx.storage.get("account")).who(),
      await this.ctx.exports.Gadget.getByName("g").label(),
      await inner.bump(),
    ];
  }
}
export class Gadget extends DurableObject {
  [restore](params) { return new Session(this.env.LABEL + " " + params.name); }
  hook(name) { return this.ctx.restore({ name }); }
  label() { return this.env.LABEL; }
}
export class Keeper extends DurableObject {
  async keep(key, value) { await this.ctx.storage.put(key, value); }
  async who(key) { return (await this.ctx.storage.get(key)).who(); }
}
export class Vendor extends WorkerEntrypoint {
  account(id) { return this.ctx.exports.Account({ props: { id } }); }
  holding(callback) { return this.ctx.exports.Account({ props: { id: "holds", callback } }); }
  counter(id) { return this.ctx.exports.Counter({ props: { id } }); }
  hook(name) { return this.ctx.exports.Gadget.getByName("g").hook(name); }
  session(name) { return new Session(name); }
  giveFunction() { return { f: (x) => x + 1 }; }
  async callBack(fn, target) { return [await fn("vendor"), await target.hello("vendor")]; }
  async request(req) { return new Response(req.method + " " + new URL(req.url).pathname + " " + (await req.text())); }
  async join(a, b) { return (await new Response(a).text()) + (await new Response(b).text()); }
  keepAccount(account) { return this.ctx.exports.Keeper.getByName("k").keep("a", account); }
  keptWho() { return this.ctx.exports.Keeper.getByName("k").who("a"); }
}
export default { fetch: () => new Response("vendor") };
`;

const APP = `
import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";

class Greeter extends RpcTarget {
  hello(to) { return "app greets " + to; }
}
// The same name as the vendor's: a stored stub must not reach this one instead.
export class Account extends WorkerEntrypoint {
  who() { return this.env.LABEL + ":" + this.ctx.props.id; }
}
export class Tally extends DurableObject {
  async bump() {
    const n = (this.ctx.storage.kv.get("n") ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    await this.ctx.storage.put("mine", this.ctx.exports.Account({ props: { id: "tally" } }));
    return (await (await this.ctx.storage.get("mine")).who()) + ":" + n;
  }
}
export class Hub extends DurableObject {
  async live() {
    const { VENDOR } = this.env;
    const f = (await VENDOR.giveFunction()).f;
    const session = await VENDOR.session("ada");
    return {
      account: await (await VENDOR.account("live")).who(),
      pipelined: await VENDOR.session("bob").hello("you"),
      session: await session.hello("me"),
      f: await f(1),
      callBack: await VENDOR.callBack((x) => "called by " + x, new Greeter()),
      request: await (await VENDOR.request(new Request("http://x/p", { method: "POST", body: "hi" }))).text(),
      join: await VENDOR.join(new Response("one ").body, new Response("two").body),
      own: await (await VENDOR.holding(this.ctx.exports.Account({ props: { id: "mine" } }))).call(),
    };
  }
  async keep() {
    const { VENDOR } = this.env;
    await this.ctx.storage.put("account", await VENDOR.account("kept"));
    await this.ctx.storage.put("own", this.ctx.exports.Account({ props: { id: "own" } }));
    await this.ctx.storage.put("nested", { list: [await VENDOR.holding(this.ctx.exports.Account({ props: { id: "inner" } }))] });
    await this.ctx.storage.put("class", await VENDOR.counter("c"));
    await this.ctx.storage.put("hook", await VENDOR.hook("hook"));
  }
  async use() {
    const get = (k) => this.ctx.storage.get(k);
    const cls = await get("class");
    const facet = this.ctx.facets.get("f", () => ({ class: cls }));
    return {
      account: await (await get("account")).who(),
      own: await (await get("own")).who(),
      nested: await (await get("nested")).list[0].call(),
      facet: await facet.bump(),
      facetOwn: await facet.own(),
      hook: await (await get("hook")).hello("app"),
    };
  }
  // A facet of the vendor's class (mine unset) or this Worker's, started again after an abort.
  async facet(mine) {
    if (!mine) await this.ctx.storage.put("class", await this.env.VENDOR.counter("c"));
    const cls = mine ? this.ctx.exports.Tally({ props: { id: "t" } }) : await this.ctx.storage.get("class");
    this.ctx.facets.abort("f");
    return this.ctx.facets.get("f", () => ({ class: cls })).bump();
  }
  async who(key) {
    try { return await (await this.ctx.storage.get(key)).who(); } catch (e) { return e.name + ": " + e.message; }
  }
  async whoNested() {
    const { list } = await this.ctx.storage.get("nested");
    try { return await list[0].who(); } catch (e) { return e.name + ": " + e.message; }
  }
  // Read back, stored again, and given back to the Worker it came from, which stores it too.
  async again() {
    const account = await this.ctx.storage.get("account");
    await this.ctx.storage.put("account2", account);
    await this.env.VENDOR.keepAccount(await this.ctx.storage.get("account2"));
    return [await (await this.ctx.storage.get("account2")).who(), await this.env.VENDOR.keptWho()];
  }
  // What workerd refuses to store: a stub over an RpcTarget, and a binding itself.
  async keepLive() {
    const kept = [];
    for (const v of [await this.env.VENDOR.session("x"), this.env.VENDOR, this.env.SELF])
      try { await this.ctx.storage.put("x", v); kept.push("stored"); }
      catch (e) { kept.push(e.name); }
    return kept;
  }
}
export default {
  async fetch(request, env, ctx) {
    const [, method, arg] = new URL(request.url).pathname.split("/");
    return Response.json((await ctx.exports.Hub.getByName("h")[method](...(arg ? [arg] : []))) ?? null);
  },
};
`;

const V = "org.example.vendor";
const A = "org.example.app";

function project(code: string, label: string, config: object): string {
  const dir = mkdtempSync(join(tmpdir(), "p651-"));
  writeFileSync(join(dir, "worker.js"), code);
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "fragment", // the same for both: a fragment's id names it, not its script name
      main: "worker.js",
      compatibility_date: "2026-01-01",
      compatibility_flags: ["allow_irrevocable_stub_storage"],
      vars: { LABEL: label },
      ...config,
    }),
  );
  return dir;
}
const vendor = (label = "vendor") =>
  project(VENDOR, label, {
    migrations: [{ tag: "v1", new_sqlite_classes: ["Counter", "Gadget", "Keeper"] }],
  });
const app = (service = V) =>
  project(APP, "app", {
    services: [
      { binding: "VENDOR", service, entrypoint: "Vendor" },
      { binding: "SELF", service: "fragment", entrypoint: "Account", props: { id: "self" } },
    ],
    migrations: [{ tag: "v1", new_sqlite_classes: ["Hub"] }],
  });

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});
function host(data: string): FragmentHost {
  const h = createFragmentHost({ data });
  cleanup.push(() => h.close());
  return h;
}
const call = async (h: FragmentHost, path: string) => {
  const res = await h.project(A)?.runtime.fetch(new Request(`http://a/${path}`));
  const text = await res?.text();
  if (res?.status !== 200) throw new Error(text);
  return JSON.parse(text as string);
};

const USED = {
  account: "vendor:kept",
  own: "app:own",
  nested: "app:inner",
  hook: "vendor hook greets app",
};

describe("live objects between the Workers of one runtime", () => {
  test("stubs, functions, RpcTargets, Requests and several streams cross both ways", async () => {
    const h = host(mkdtempSync(join(tmpdir(), "p651-data-")));
    await h.add(V, vendor());
    await h.add(A, app());
    expect(await call(h, "live")).toEqual({
      account: "vendor:live",
      pipelined: "bob greets you",
      session: "ada greets me",
      f: 2,
      callBack: ["called by vendor", "app greets vendor"],
      request: "POST /p hi",
      join: "one two",
      own: "app:mine",
    });
    expect(await call(h, "keepLive")).toEqual(Array(3).fill("DataCloneError"));
  });

  test("a stored stub, class handle or persistent stub reaches the Worker that made it, after a restart too", async () => {
    const data = mkdtempSync(join(tmpdir(), "p651-data-"));
    const [v, a] = [vendor(), app()];
    let h = host(data);
    await h.add(V, v);
    await h.add(A, a);
    await call(h, "keep");
    expect(await call(h, "use")).toEqual({
      ...USED,
      facet: "vendor:c:1",
      facetOwn: ["vendor:facet", "vendor", "vendor:in:1"],
    });
    expect(await call(h, "again")).toEqual(["vendor:kept", "vendor:kept"]);
    await h.close();

    h = host(data);
    await h.add(A, a);
    // The Worker it came from is not there (yet): said so, and it works once it is.
    expect(await call(h, "who/account")).toBe(
      `ServiceUnavailableError: a stored stub → "${V}" Account.who(): no fragment "${V}" is active on this host`,
    );
    expect(await call(h, "who/own")).toBe("app:own");
    await h.add(V, v);
    expect(await call(h, "use")).toEqual({
      ...USED,
      facet: "vendor:c:2",
      facetOwn: ["vendor:facet", "vendor", "vendor:in:2"],
    });
    expect(await call(h, "again")).toEqual(["vendor:kept", "vendor:kept"]);
  });

  test("a stored stub runs the code its Worker has now", async () => {
    const h = host(mkdtempSync(join(tmpdir(), "p651-data-")));
    await h.add(V, vendor());
    await h.add(A, app());
    await call(h, "keep");
    await h.remove(V);
    await h.add(V, vendor("vendor2"));
    expect(await call(h, "who/account")).toBe("vendor2:kept");
  });

  test("a facet keeps its data, in memory too, when its class comes from another Worker", async () => {
    for (const data of [undefined, mkdtempSync(join(tmpdir(), "p651-data-"))]) {
      const h = createFragmentHost(data ? { data } : {});
      cleanup.push(() => h.close());
      const v = vendor();
      await h.add(V, v);
      await h.add(A, app());
      expect(await call(h, "facet")).toBe("vendor:c:1");
      // The vendor's next runtime, then this Worker's own class, then the vendor's again: the same
      // database each time, with the exports of the class's Worker.
      await h.remove(V);
      await h.add(V, v);
      expect(await call(h, "facet")).toBe("vendor:c:2");
      expect(await call(h, "facet/mine")).toBe("app:tally:3");
      expect(await call(h, "facet")).toBe("vendor:c:4");
    }
  });

  test("a loaded Worker's objects store its own stubs, whichever of its exports made them", async () => {
    const LOADED = `
import { DurableObject, WorkerEntrypoint, exports } from "cloudflare:workers";
export class Account extends WorkerEntrypoint { who() { return "loaded " + this.ctx.props.id; } }
export class Other extends DurableObject {
  async keep(stub) { await this.ctx.storage.put("s", stub); return (await this.ctx.storage.get("s")).who(); }
}
export class Main extends DurableObject {
  async run() {
    const kept = [];
    for (const [id, from] of [["ctx", this.ctx.exports], ["imported", exports]]) {
      const stub = from.Account({ props: { id } });
      await this.ctx.storage.put(id, stub);
      kept.push(await (await this.ctx.storage.get(id)).who());
      kept.push(await this.ctx.facets.get("o", () => ({ class: from.Other })).keep(stub));
    }
    return kept;
  }
}`;
    const HOST = `
import { DurableObject } from "cloudflare:workers";
export class Host extends DurableObject {
  run() {
    const code = { compatibilityDate: "2026-01-01", mainModule: "w.js", modules: { "w.js": ${JSON.stringify(LOADED)} } };
    const cls = this.env.LOADER.get("x", () => code).getDurableObjectClass("Main");
    return this.ctx.facets.get("f", () => ({ class: cls })).run();
  }
}
export default { fetch: async (r, env, ctx) => Response.json(await ctx.exports.Host.getByName("h").run()) };`;
    const p = await loadProject(
      project(HOST, "host", {
        worker_loaders: [{ binding: "LOADER" }],
        migrations: [{ tag: "v1", new_sqlite_classes: ["Host"] }],
      }),
    );
    cleanup.push(() => p.close());
    expect(await (await p.fetch(new Request("http://h/"))).json()).toEqual([
      "loaded ctx",
      "loaded ctx",
      "loaded imported",
      "loaded imported",
    ]);
  });

  test("two projects loaded side by side, by the names their embedder gives", async () => {
    const data = mkdtempSync(join(tmpdir(), "p651-data-"));
    const v = await loadProject(vendor(), { serviceName: V });
    cleanup.push(() => v.close());
    const a = await loadProject(app(), {
      data,
      serviceName: A,
      services: (s) =>
        s === V ? { kind: "runtime", runtime: v.runtime } : { kind: "unavailable", reason: "none" },
    });
    cleanup.push(() => a.close());
    const fetch = async (p: string) => (await a.runtime.fetch(new Request(`http://a/${p}`))).json();
    await fetch("keep");
    expect(await fetch("who/account")).toBe("vendor:kept");
  });

  test("a stored stub whose Worker moved to another host: its entrypoints over the link, the rest refused", async () => {
    const data = mkdtempSync(join(tmpdir(), "p651-data-"));
    const [v, a] = [vendor(), app()];
    const both = host(data);
    await both.add(V, v);
    await both.add(A, a);
    await call(both, "keep");
    await both.close();

    const there = createFragmentHost();
    cleanup.push(() => there.close());
    await there.add(V, v);
    const here = createFragmentHost({
      data,
      routes: { [V]: { host: "url:http://there.example/link" } },
      remote: { fetch: (req) => there.serveLink(req) },
    });
    cleanup.push(() => here.close());
    await here.add(A, a);
    expect(await call(here, "who/account")).toBe("vendor:kept");
    expect(await call(here, "who/hook")).toBe(
      `ServiceUnavailableError: a stored stub → "${V}": it is on another host, where only its entrypoints are reached`,
    );
    // Its props hold a live object, which no link carries.
    expect(await call(here, "whoNested")).toBe(
      `DataCloneError: a stored stub → "${V}" Account.who(): the props.callback is a stub; only structured-cloneable values and streams cross to a fragment on another host`,
    );
  });
});
