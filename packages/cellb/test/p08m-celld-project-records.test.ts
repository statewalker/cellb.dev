import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { loadProject } from "../src/project/node-load.js";

// In celld's storage format a project keeps CellB's own records next to its cells: the class
// migrations applied (`__cellb_migrations.sqlite`) and the alarm index (`__cellb_alarms.sqlite`).
// KV, queues, D1 and cron run workerd's services in either format, whose namespaces are placed in
// workerd's layout; placing one must leave those records alone. In workerd's format they are
// records of an earlier layout, and the project's own namespaces retire them.

const INDEX = `export class Counter {
  constructor(state) { this.state = state; }
  async fetch(req) {
    const n = ((await this.state.storage.get("n")) ?? 0) + 1;
    await this.state.storage.put("n", n);
    if (new URL(req.url).searchParams.has("alarm"))
      await this.state.storage.setAlarm(Date.now() + 3_600_000);
    return new Response(String(n));
  }
  alarm() {}
}
export default {
  async fetch(req, env) {
    await env.KV.put("k", "v");
    await env.Q.send("m");
    const stub = env.COUNTER.get(env.COUNTER.idFromName("a"));
    return stub.fetch(req);
  },
  async queue(batch) { for (const m of batch.messages) m.ack(); },
};`;

function project() {
  const dir = mkdtempSync(join(tmpdir(), "p08m-"));
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "m",
      main: "index.js",
      compatibility_date: "2026-01-01",
      durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Counter"] }],
      kv_namespaces: [{ binding: "KV", id: "ns" }],
      queues: {
        producers: [{ binding: "Q", queue: "jobs" }],
        consumers: [{ queue: "jobs", max_batch_timeout: 0 }],
      },
    }),
  );
  writeFileSync(join(dir, "index.js"), INDEX);
  return dir;
}

const tags = (data: string) => {
  const db = new DatabaseSync(join(data, "__cellb_migrations.sqlite"), { readOnly: true });
  try {
    return db
      .prepare("SELECT tag FROM tags ORDER BY seq")
      .all()
      .map((r) => r.tag);
  } finally {
    db.close();
  }
};
const alarms = (data: string) => {
  const db = new DatabaseSync(join(data, "__cellb_alarms.sqlite"), { readOnly: true });
  try {
    return (db.prepare("SELECT count(*) AS n FROM alarms").get() as { n: number }).n;
  } finally {
    db.close();
  }
};

describe("P08m a celld-format project keeps its records next to workerd's services", () => {
  it("the class-migration record and the alarm index survive KV and queues, start after start", async () => {
    const dir = project();
    const data = mkdtempSync(join(tmpdir(), "p08m-data-"));
    const first = await loadProject(dir, { data, format: "celld" });
    const r = await first.runtime.fetch(new Request("http://m/?alarm"));
    expect(await r.text()).toBe("1");
    await first.runtime.close();
    expect(tags(data)).toEqual(["v1"]);
    expect(alarms(data)).toBe(1);

    for (const n of ["2", "3"]) {
      const again = await loadProject(dir, { data, format: "celld" });
      expect(existsSync(join(data, "__cellb_migrations.sqlite"))).toBe(true);
      const res = await again.runtime.fetch(new Request("http://m/"));
      expect(await res.text()).toBe(n);
      await again.runtime.close();
      expect(tags(data)).toEqual(["v1"]);
      expect(alarms(data)).toBe(1);
    }
  });
});
