// The Cloudflare side: the application wrapped with the migrator's two lines.
import { migratable, migrationRoute } from "@rivet-dev/durable-object-migrator/worker";
import { app, Counter as CounterImpl } from "./counter.js";

export const Counter = migratable(CounterImpl);

export default {
  async fetch(req, env) {
    const migrator = migrationRoute(req, env, { token: env.WORKER_MIGRATOR_TOKEN });
    if (migrator) return migrator;
    try {
      return await app(req, env);
    } catch (e) {
      return new Response(String(e?.message ?? e), { status: 503 });
    }
  },
};
