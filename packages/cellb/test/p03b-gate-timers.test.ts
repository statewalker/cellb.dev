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

  // workerd's handle_cross_request_promise_resolution: a settlement from another request runs the
  // continuation in the object's context, behind its input lock (statewalker/cellb.dev#339).
  for (const [flag, expected] of [
    ["handle_cross_request_promise_resolution", ["critical section done", "settled"]],
    ["no_handle_cross_request_promise_resolution", ["settled", "critical section done"]],
  ] as const)
    it(`a Promise.withResolvers() settled from another request, with ${flag}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "gate-resolvers-"));
      writeFileSync(
        join(dir, "wrangler.jsonc"),
        JSON.stringify({
          name: "r",
          main: "index.js",
          compatibility_date: "2026-01-01",
          compatibility_flags: [flag],
          durable_objects: { bindings: [{ name: "NS", class_name: "R" }] },
          migrations: [{ tag: "v1", new_sqlite_classes: ["R"] }],
        }),
      );
      writeFileSync(
        join(dir, "index.js"),
        `import { DurableObject } from "cloudflare:workers";
        export class R extends DurableObject {
          async run() {
            const order = [];
            const { promise, resolve } = Promise.withResolvers();
            const settled = promise.then(() => order.push("settled"));
            await this.ctx.blockConcurrencyWhile(async () => {
              globalThis.resolveIt = resolve;
              while (!globalThis.resolved) await scheduler.wait(1);
              await scheduler.wait(10);
              order.push("critical section done");
            });
            await settled;
            return order;
          }
        }
        export default { async fetch(req, env) {
          const pending = env.NS.getByName("x").run();
          while (!globalThis.resolveIt) await scheduler.wait(1);
          globalThis.resolveIt();
          globalThis.resolved = true;
          return Response.json(await pending);
        } };`,
      );
      const { runtime } = await loadNodeProject(dir, {
        openSql: nodeSqliteOpener(),
        files: new MemFilesApi(),
      });
      try {
        expect(await (await runtime.fetch(new Request("http://r/"))).json()).toEqual(expected);
      } finally {
        await runtime.close();
        const g = globalThis as { resolveIt?: unknown; resolved?: unknown };
        delete g.resolveIt;
        delete g.resolved;
      }
    }, 30_000);
  // Not `new Promise(executor)`'s own resolvers, nor a subclass's: Worker code's `Promise` stays
  // the realm's, whose identity code relies on (statewalker/cellb.dev#339, docs/gaps.md).
  for (const flag of [
    "handle_cross_request_promise_resolution",
    "no_handle_cross_request_promise_resolution",
  ])
    it(`new Promise(executor) is the realm's Promise, with ${flag}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "gate-executor-"));
      writeFileSync(
        join(dir, "wrangler.jsonc"),
        JSON.stringify({
          name: "e",
          main: "index.js",
          compatibility_date: "2026-01-01",
          compatibility_flags: [flag],
          durable_objects: { bindings: [{ name: "NS", class_name: "E" }] },
          migrations: [{ tag: "v1", new_sqlite_classes: ["E"] }],
        }),
      );
      writeFileSync(
        join(dir, "index.js"),
        `import { DurableObject } from "cloudflare:workers";
        class Sub extends Promise {}
        export class E extends DurableObject {
          async run() {
            const order = [];
            let resolve, resolveSub;
            const promise = new Promise((r) => { resolve = r; });
            const sub = new Sub((r) => { resolveSub = r; });
            const settled = Promise.all([
              promise.then(() => order.push("settled")),
              sub.then(() => order.push("sub")),
            ]);
            await this.ctx.blockConcurrencyWhile(async () => {
              globalThis.resolveExecutor = () => { resolve(); resolveSub(); };
              while (!globalThis.resolvedExecutor) await scheduler.wait(1);
              await scheduler.wait(10);
              order.push("critical section done");
            });
            await settled;
            return { order, identity: [
              promise instanceof Promise, sub instanceof Sub, Promise.resolve(promise) === promise,
              (async () => {})() instanceof Promise, Object.getPrototypeOf(promise) === Promise.prototype,
              promise.constructor === Promise, (async () => {})().constructor === Promise,
              Promise === globalThis.Promise,
            ] };
          }
        }
        export default { async fetch(req, env) {
          const pending = env.NS.getByName("x").run();
          while (!globalThis.resolveExecutor) await scheduler.wait(1);
          globalThis.resolveExecutor();
          globalThis.resolvedExecutor = true;
          return Response.json(await pending);
        } };`,
      );
      const { runtime } = await loadNodeProject(dir, {
        openSql: nodeSqliteOpener(),
        files: new MemFilesApi(),
      });
      try {
        expect(await (await runtime.fetch(new Request("http://e/"))).json()).toEqual({
          order: ["settled", "sub", "critical section done"],
          identity: [true, true, true, true, true, true, true, true],
        });
      } finally {
        await runtime.close();
        const g = globalThis as { resolveExecutor?: unknown; resolvedExecutor?: unknown };
        delete g.resolveExecutor;
        delete g.resolvedExecutor;
      }
    }, 30_000);
});
