import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";

// workerd's timers wait for the input lock: a setTimeout()/setInterval() callback set outside an
// open blockConcurrencyWhile() section fires only once the section has ended; one set inside it
// fires in it (statewalker/cellb.dev#518).
describe("P03b timers and blockConcurrencyWhile() in a project", () => {
  it("holds setTimeout() and setInterval() callbacks set outside an open section", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gate-timers-"));
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "t",
        main: "index.js",
        compatibility_date: "2026-01-01",
        durable_objects: { bindings: [{ name: "NS", class_name: "T" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["T"] }],
      }),
    );
    writeFileSync(
      join(dir, "index.js"),
      `import { DurableObject } from "cloudflare:workers";
      export class T extends DurableObject {
        async run() {
          const events = [];
          const outer = new Promise((r) => setTimeout((tag) => { events.push(tag); r(); }, 10, "timeout"));
          let ticks = 0;
          const interval = new Promise((r) => {
            const id = setInterval(() => { events.push("interval"); if (++ticks === 2) { clearInterval(id); r(); } }, 15);
          });
          await this.ctx.blockConcurrencyWhile(async () => {
            await new Promise((r) => setTimeout(r, 100));
            events.push("critical section");
          });
          await Promise.all([outer, interval]);
          return events;
        }
      }
      export default { async fetch(req, env) {
        return Response.json(await env.NS.getByName("x").run());
      } };`,
    );
    const { runtime } = await loadNodeProject(dir, {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
    });
    try {
      const events = await (await runtime.fetch(new Request("http://t/"))).json();
      expect(events).toEqual(["critical section", "timeout", "interval", "interval"]);
    } finally {
      await runtime.close();
    }
  }, 30_000);
});
