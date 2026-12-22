import { DurableObject } from "cloudflare:workers";

// Counts in the KV API, with an alarm far ahead.
export class Counter extends DurableObject {
  async bump() {
    const n = ((await this.ctx.storage.get("n")) ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    await this.ctx.storage.setAlarm(4102444800000);
    return n;
  }
  alarm() {}
}

// Counts in a SQL table only.
export class SqlOnly extends DurableObject {
  bump() {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS t (n INTEGER)");
    sql.exec("INSERT INTO t VALUES (1)");
    return sql.exec("SELECT count(*) AS n FROM t").one().n;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    switch (url.pathname) {
      case "/write": {
        const unique = env.S.newUniqueId();
        await env.S.get(unique).bump();
        await env.DB.exec("CREATE TABLE IF NOT EXISTS t (v TEXT)");
        await env.DB.prepare("INSERT INTO t VALUES (?)").bind("x").run();
        await env.KV.put("k", "v");
        await env.B.put("k", "hello");
        return Response.json({
          counter: await env.C.getByName("c").bump(),
          sql: await env.S.getByName("s").bump(),
          unique: unique.toString(),
        });
      }
      case "/read": {
        const unique = url.searchParams.get("unique");
        return Response.json({
          counter: await env.C.getByName("c").bump(),
          sql: await env.S.getByName("s").bump(),
          unique: unique ? await env.S.get(env.S.idFromString(unique)).bump() : null,
          // a binding that lost its data answers its error, the others still read
          d1: await env.DB.prepare("SELECT count(*) AS n FROM t")
            .first()
            .then((r) => r?.n ?? null, String),
          kv: await env.KV.get("k").catch(String),
          r2: (await (await env.B.get("k"))?.text()) ?? null,
        });
      }
    }
    return new Response("?", { status: 404 });
  },
};
