import { DurableObject, WorkflowEntrypoint } from "cloudflare:workers";

export class Part extends DurableObject {
  bump() {
    const n = (this.ctx.storage.kv.get("n") ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    return n;
  }
}

export class Notes extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS notes (text TEXT)");
  }
  add(text) {
    this.ctx.storage.sql.exec("INSERT INTO notes VALUES (?)", text);
    return this.list();
  }
  list() {
    return [...this.ctx.storage.sql.exec("SELECT text FROM notes ORDER BY rowid")].map(
      (r) => r.text,
    );
  }
  part() {
    return this.ctx.facets.get("part", () => ({ class: this.ctx.exports.Part })).bump();
  }
  /** Adds a note when the alarm fires, `ms` from now. */
  later(ms) {
    return this.ctx.storage.setAlarm(Date.now() + ms);
  }
  alarm() {
    this.add(`alarm of ${this.ctx.id.name}`);
  }
  /** A call that is under way for `ms`, then writes through another object. */
  async slowly(ms, text, other) {
    await new Promise((r) => setTimeout(r, ms));
    this.add(text);
    return other ? this.env.NOTES.getByName(other).add(text) : this.list();
  }
  /** Answers at once, and writes `ms` later. */
  behind(ms, text) {
    this.ctx.waitUntil(new Promise((r) => setTimeout(r, ms)).then(() => this.add(text)));
  }
  fetch() {
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
}

export class Export extends WorkflowEntrypoint {
  async run(event, step) {
    const log = this.env.NOTES.getByName(event.payload.log);
    await step.do("first", () => log.add("first").then(() => null));
    await step.sleep("pause", event.payload.pause);
    await step.do("second", () => log.add("second").then(() => null));
    return "done";
  }
}

export default {
  async fetch(req, env) {
    const [, name, method] = new URL(req.url).pathname.split("/");
    if (method === "socket") return env.NOTES.getByName(name).fetch(req);
    try {
      const args = await req.json();
      const target =
        name === "workflow"
          ? {
              start: (id, params) => env.EXPORT.create({ id, params }).then(() => null),
              status: async (id) => (await env.EXPORT.get(id)).status(),
            }
          : env.NOTES.getByName(name);
      return Response.json((await target[method](...args)) ?? null);
    } catch (e) {
      return Response.json({ error: `${e.name}: ${e.message}` }, { status: 500 });
    }
  },
};
