import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";

// A loaded Worker's Tail Workers learn which event each trace is for, as on workerd: an RPC call
// gives `event: { rpcMethod }`, a fetch `event: { request }`. Cloudflare OS's code mode skips the
// trace of its `verify()` call by its rpcMethod and waits for the one of `run()`.

const MAIN = `import { WorkerEntrypoint } from "cloudflare:workers";
export default class extends WorkerEntrypoint {
  verify() { return true; }
  run(n) { console.log("ran", n); return n; }
  fetch(request) { console.log("fetched"); return new Response("ok"); }
}`;

const WORKER = `
export default {
  async fetch(request, env) {
    const traces = [];
    const tail = { tail(events) { traces.push(...events); } };
    const entry = env.LOADER.get("child", () => ({
      compatibilityDate: "2026-01-01",
      mainModule: "main.js",
      modules: { "main.js": ${JSON.stringify(MAIN)} },
      tails: [tail],
    })).getEntrypoint();
    await entry.verify();
    await entry.run(42);
    await (await entry.fetch("http://child/x")).text();
    await new Promise((r) => setTimeout(r, 10)); // traces are delivered after each call settles
    return Response.json(
      traces.map((t) => ({ event: t.event, logs: t.logs.map((l) => l.message), outcome: t.outcome })),
    );
  },
};`;

describe("P90 Worker Loader: what Tail Workers learn of each event", () => {
  it("an RPC call is { rpcMethod }, a fetch { request }", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p90-"));
    writeFileSync(join(dir, "worker.js"), WORKER);
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "p90",
        main: "worker.js",
        compatibility_date: "2026-01-01",
        worker_loaders: [{ binding: "LOADER" }],
      }),
    );
    const { runtime } = await loadNodeProject(dir, {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
    });
    try {
      const text = await (await runtime.fetch(new Request("http://w/"))).text();
      expect(text.startsWith("[") ? JSON.parse(text) : text).toEqual([
        { event: { rpcMethod: "verify" }, logs: [], outcome: "ok" },
        { event: { rpcMethod: "run" }, logs: [["ran", 42]], outcome: "ok" },
        {
          event: { request: { url: "http://child/x", method: "GET" } },
          logs: [["fetched"]],
          outcome: "ok",
        },
      ]);
    } finally {
      await runtime.close();
    }
  });
});
