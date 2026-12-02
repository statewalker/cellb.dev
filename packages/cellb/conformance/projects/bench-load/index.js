import { DurableObject } from "cloudflare:workers";

export class Cell extends DurableObject {
  /** A KV write: one commit per call. */
  inc() {
    const n = (this.ctx.storage.kv.get("n") ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    return n;
  }
  /** A KV read: no commit. */
  read() {
    return this.ctx.storage.kv.get("n") ?? 0;
  }
  /** A SQL write with an index, and an aggregate over the table. */
  sql(text) {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, at INTEGER, text TEXT)");
    sql.exec("CREATE INDEX IF NOT EXISTS events_at ON events(at)");
    sql.exec("INSERT INTO events (at, text) VALUES (?, ?)", Date.now(), text);
    return sql.exec("SELECT count(*) AS c FROM events WHERE at > ?", Date.now() - 60_000).one().c;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const [, op, name] = url.pathname.split("/");
    if (op === "hello") return new Response("ok");
    const cell = env.CELL.getByName(name ?? "hot");
    if (op === "inc") return new Response(String(await cell.inc()));
    if (op === "read") return new Response(String(await cell.read()));
    if (op === "sql") return new Response(String(await cell.sql(`row ${name}`)));
    return new Response("not found", { status: 404 });
  },
};
