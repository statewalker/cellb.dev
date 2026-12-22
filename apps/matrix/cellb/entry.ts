// The CellB entry of the Matrix homeserver: matrix-workers' Worker (../src/index.ts) unchanged,
// plus its D1 schema. On Cloudflare, matrix-workers' schema is applied by hand with
// `wrangler d1 execute` before the first deploy (its DEPLOYMENT.md); here each fresh database
// gets it before the Worker answers its first request, in Node and in a browser tab alike.
// The files are recorded in `d1_migrations`, the table `wrangler d1 migrations` uses.
import app from "../src/index";
import { execLines } from "./exec-lines";
import { MIGRATIONS } from "./migrations";

export * from "../src/index";

type Env = { DB: D1Database };

let ready: Promise<void> | undefined;

/** Applies the schema files not yet recorded in `d1_migrations`, in order. */
export async function migrate(db: D1Database): Promise<string[]> {
  await db.exec(
    "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
  );
  const { results } = await db.prepare("SELECT name FROM d1_migrations").all<{ name: string }>();
  const done = new Set(results.map((r) => r.name));
  const applied: string[] = [];
  for (const [name, sql] of MIGRATIONS) {
    if (done.has(name)) continue;
    await db.exec(execLines(sql));
    await db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").bind(name).run();
    applied.push(name);
  }
  return applied;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // One attempt per isolate; a failed one is retried by the next request.
    ready ??= migrate(env.DB).then(
      () => undefined,
      (err) => {
        ready = undefined;
        throw err;
      },
    );
    await ready;
    return app.fetch(request, env as never, ctx);
  },
} satisfies ExportedHandler<Env>;
