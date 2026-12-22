import { DurableObject } from "cloudflare:workers";

// Which runtime answers. CellB gives Worker code workerd's navigator, so nothing in the code
// tells the two apart: the interop tests start workerd with RUNTIME=workerd in its vars
// (e2e/workerd-interop.ts, wrangler.workerd.json).
const runtime = (env) => env.RUNTIME ?? "cellb";

// Values of several kinds, carried through every hop and returned.
const PAYLOAD = () => ({
  map: new Map([["k", 1], [2, new Set(["x", null])]]),
  date: new Date(0),
  bytes: new Uint8Array([1, 2, 3, 250]),
  nested: { a: [1, "two", null, { deep: true }], big: 2n ** 70n, f: -0.5 },
});
const plain = (v) =>
  JSON.parse(
    JSON.stringify(v, (_k, x) =>
      x instanceof Map
        ? { map: [...x].map(([k, y]) => [k, y instanceof Set ? { set: [...y] } : y]) }
        : typeof x === "bigint"
          ? { bigint: String(x) }
          : x instanceof Uint8Array
            ? { bytes: [...x] }
            : x,
    ),
  );

export class Hop extends DurableObject {
  /** Pins where the object was created (which node first served it). */
  place(where) {
    this.ctx.storage.kv.put("where", where);
    return { name: this.ctx.id.name, where, runtime: runtime(this.env) };
  }
  /** Records this hop, then calls the next object of `path` (object to object), and so on. */
  async hop(path, payload, trail = []) {
    const n = (this.ctx.storage.kv.get("n") ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    const me = { name: this.ctx.id.name, where: this.ctx.storage.kv.get("where") ?? null, runtime: runtime(this.env), n };
    const next = [...trail, me];
    if (!path.length) return { trail: next, payload };
    return this.env.HOP.getByName(path[0]).hop(path.slice(1), payload, next);
  }
  /** Fails at the end of `path`: the error comes back through every hop. */
  async fail(path) {
    if (!path.length) throw new RangeError(`refused by ${this.ctx.id.name}`);
    return this.env.HOP.getByName(path[0]).fail(path.slice(1));
  }
  /** An HTTP request object to object: `fetch` of the next object, with a body. */
  async fetch(request) {
    const url = new URL(request.url);
    const rest = url.searchParams.get("path") ? url.searchParams.get("path").split(",") : [];
    const body = await request.text();
    const me = `${this.ctx.id.name}@${this.ctx.storage.kv.get("where") ?? "?"}`;
    if (!rest.length)
      return new Response(`${body} > ${me}`, { status: 201, headers: { "x-last": this.ctx.id.name } });
    const next = new URL("http://do/");
    if (rest.length > 1) next.searchParams.set("path", rest.slice(1).join(","));
    return this.env.HOP.getByName(rest[0]).fetch(new Request(next, { method: "POST", body: `${body} > ${me}` }));
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const op = url.pathname.slice(1);
    const path = (url.searchParams.get("path") ?? "").split(",").filter(Boolean);
    try {
      if (op === "place")
        return Response.json(await env.HOP.getByName(path[0]).place(url.searchParams.get("where")));
      if (op === "hop") {
        const r = await env.HOP.getByName(path[0]).hop(path.slice(1), PAYLOAD());
        return Response.json({ trail: r.trail, payload: plain(r.payload), same: plain(r.payload).nested.big.bigint === String(2n ** 70n) });
      }
      if (op === "fail")
        return env.HOP.getByName(path[0]).fail(path.slice(1)).then(
          () => new Response("no error"),
          (e) => new Response(`${e.name}: ${e.message}`),
        );
      if (op === "cache") {
        // The Cache API, one cache across the cluster's nodes: `v` puts, `delete` deletes, else
        // a match.
        const key = new Request(`https://cache.example/${url.searchParams.get("k")}`);
        const v = url.searchParams.get("v");
        if (v !== null) {
          const headers = { "cache-control": "max-age=3600" };
          await caches.default.put(key, new Response(v, { headers }));
          return new Response("put");
        }
        if (url.searchParams.has("delete")) return new Response(String(await caches.default.delete(key)));
        const hit = await caches.default.match(key);
        return new Response(hit ? `hit ${await hit.text()}` : "miss");
      }
      if (op === "fetch") {
        const next = new URL("http://do/");
        if (path.length > 1) next.searchParams.set("path", path.slice(1).join(","));
        const r = await env.HOP.getByName(path[0]).fetch(new Request(next, { method: "POST", body: "start" }));
        return new Response(`${r.status} ${r.headers.get("x-last")} ${await r.text()}`);
      }
      return new Response("not found", { status: 404 });
    } catch (e) {
      return new Response(`${e?.name}: ${e?.message}`, { status: 500 });
    }
  },
};
