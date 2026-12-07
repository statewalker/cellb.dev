// A Durable Object as Workers code is written today: a class that extends DurableObject, its
// state in the object's own SQLite (ctx.storage.sql), and methods the Worker calls over RPC
// through a stub (env.COUNTER.getByName). CellB runs it unchanged, as Cloudflare, workerd and
// celld do: in this page's tabs, in Node, or on a celld fleet.
import { DurableObject } from "cloudflare:workers";

interface Env {
  COUNTER: DurableObjectNamespace<Counter>;
}

export class Counter extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS counter (id INTEGER PRIMARY KEY, n INTEGER)");
  }

  /** The stored count (0 before the first write). */
  get(): number {
    const row = this.ctx.storage.sql
      .exec<{ n: number }>("SELECT n FROM counter WHERE id = 1")
      .toArray()[0];
    return row?.n ?? 0;
  }

  /** Adds one and returns the new count; the write commits before the answer leaves. */
  increment(): number {
    return this.#add(1);
  }

  /** Subtracts one and returns the new count. */
  decrement(): number {
    return this.#add(-1);
  }

  /** Sets the count back to 0. */
  reset(): number {
    this.ctx.storage.sql.exec("DELETE FROM counter");
    return 0;
  }

  #add(by: number): number {
    return this.ctx.storage.sql
      .exec<{ n: number }>(
        "INSERT INTO counter (id, n) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET n = n + excluded.n RETURNING n",
        by,
      )
      .one().n;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const name = url.searchParams.get("name") ?? "default";
    // One Counter per name, wherever it runs: each route is an RPC call to one of its methods.
    const counter = env.COUNTER.getByName(name);
    const op = url.pathname.slice(1) || "get";
    if (op === "get" && request.method === "GET")
      return Response.json({ name, n: await counter.get() });
    if (op !== "increment" && op !== "decrement" && op !== "reset")
      return new Response("not found", { status: 404 });
    if (request.method !== "POST")
      return new Response("use POST", { status: 405, headers: { allow: "POST" } });
    return Response.json({ name, n: await counter[op]() });
  },
} satisfies ExportedHandler<Env>;
