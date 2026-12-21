import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { ctxExports } from "../src/core/handles.js";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";
import {
  DurableObject,
  WorkerEntrypoint,
  WorkflowEntrypoint,
} from "../src/project/cloudflare-workers.js";

// statewalker/cellb.dev#533: workerd's ctx.exports holds a WorkflowEntrypoint class only when the
// configuration declares a Workflow of it, and then as a binding of that Workflow (an object of
// its own, `WorkflowImpl` as env's), after the WorkerEntrypoint classes (server/bindings.rs's
// loopback_globals); the classes of the services the bindings use are never there. Recorded with
// workerd serve: conformance/golden-workerd-serve/workflow-exports.json.

const WORKER = `
import { DurableObject, WorkerEntrypoint, WorkflowEntrypoint } from "cloudflare:workers";
export class Flow extends WorkflowEntrypoint { async run(event) { return event.payload ?? null; } }
export class Spare extends WorkflowEntrypoint { async run() { return null; } }
export class Entry extends WorkerEntrypoint {}
export class Obj extends DurableObject {}
export const helper = { hi() { return "helper"; } };
export default {
  async fetch(req, env, ctx) {
    const flow = ctx.exports.Flow;
    const made = await flow.create({ id: "made" });
    const seen = await env.FLOW.get("made");
    return Response.json({
      keys: Object.keys(ctx.exports),
      same: flow === env.FLOW,
      proto: Object.getPrototypeOf(flow) === Object.getPrototypeOf(env.FLOW),
      name: flow.constructor.name,
      tag: Object.prototype.toString.call(flow),
      own: Object.keys(flow),
      ids: [made.id, seen.id],
    });
  },
  async queue() {},
  async scheduled() {},
};`;

async function load() {
  const dir = mkdtempSync(join(tmpdir(), "p533-"));
  writeFileSync(join(dir, "worker.js"), WORKER);
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "p533",
      main: "worker.js",
      compatibility_date: "2026-01-01",
      workflows: [{ binding: "FLOW", name: "p533-flow", class_name: "Flow" }],
      durable_objects: { bindings: [{ name: "OBJ", class_name: "Obj" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Obj"] }],
      kv_namespaces: [{ binding: "KV", id: "p533-kv" }],
      d1_databases: [{ binding: "DB", database_name: "p533", database_id: "p533-db" }],
      queues: { producers: [{ binding: "QUEUE", queue: "p533-work" }] },
      triggers: { crons: ["0 0 1 1 *"] },
    }),
  );
  return (await loadNodeProject(dir, { openSql: nodeSqliteOpener(), files: new MemFilesApi() }))
    .runtime;
}

describe("P533 ctx.exports and Workflows, as workerd's", () => {
  it("holds a declared Workflow as a binding of its own, and no other Workflow class or service class", async () => {
    const runtime = await load();
    try {
      const res = await runtime.fetch(new Request("http://w/"));
      expect(await res.json()).toEqual({
        keys: ["default", "helper", "Entry", "Flow", "Obj"],
        same: false,
        proto: true,
        name: "WorkflowImpl",
        tag: "[object WrappedBinding]",
        own: [],
        ids: ["made", "made"],
      });
      expect(Object.keys(runtime.exports)).toEqual(["default", "helper", "Entry", "Flow", "Obj"]);
    } finally {
      await runtime.close();
    }
  }, 30_000);

  it("without a Workflow of it (a loaded Worker's code), a WorkflowEntrypoint class has no entry", () => {
    class Flow extends (WorkflowEntrypoint as unknown as new (c: unknown, e: unknown) => object) {}
    class Entry extends (WorkerEntrypoint as unknown as new (c: unknown, e: unknown) => object) {}
    class Obj extends (DurableObject as unknown as new (c: unknown, e: unknown) => object) {}
    const module = { Entry, Flow, Obj, default: { fetch: () => new Response() } };
    expect(Object.keys(ctxExports(module, {}))).toEqual(["default", "Entry", "Obj"]);
    const workflow = { create() {} };
    const exports = ctxExports(module, {}, { Flow: workflow });
    expect(Object.keys(exports)).toEqual(["default", "Entry", "Flow", "Obj"]);
    expect(exports.Flow).toBe(workflow);
  });
});
