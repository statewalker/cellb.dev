// The application: a counter whose state is in SQL, KV and an alarm. The same module runs on
// the Cloudflare stand-in (wrapped by the migrator, cloudflare.js) and on cellb (index.js).
import { DurableObject } from "cloudflare:workers";

export class Counter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS hits (n INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT)",
    );
  }
  async hit(tag) {
    this.ctx.storage.sql.exec("INSERT INTO hits (at) VALUES (?)", tag);
    const n = (await this.ctx.storage.get("count")) ?? 0;
    await this.ctx.storage.put("count", n + 1);
    await this.ctx.storage.put("last", { tag, when: new Date(0) });
    return this.read();
  }
  async read() {
    const rows = this.ctx.storage.sql.exec("SELECT n, at FROM hits ORDER BY n").toArray();
    return {
      count: (await this.ctx.storage.get("count")) ?? 0,
      last: (await this.ctx.storage.get("last")) ?? null,
      hits: rows.map((r) => `${r.n}:${r.at}`),
      alarm: await this.ctx.storage.getAlarm(),
      name: this.ctx.id.name ?? null,
    };
  }
  async arm(at) {
    await this.ctx.storage.setAlarm(at);
    return this.read();
  }
  async alarm() {
    await this.ctx.storage.put("fired", true);
  }
  async fired() {
    return (await this.ctx.storage.get("fired")) ?? false;
  }
}

export async function app(req, env) {
  const url = new URL(req.url);
  const [, op, name, arg] = url.pathname.split("/");
  const stub = env.COUNTER.get(env.COUNTER.idFromName(name));
  let out;
  if (op === "hit") out = await stub.hit(arg ?? "x");
  else if (op === "read") out = await stub.read();
  else if (op === "arm") out = await stub.arm(Number(arg));
  else if (op === "fired") out = await stub.fired();
  else return new Response("not found", { status: 404 });
  return Response.json(out);
}
