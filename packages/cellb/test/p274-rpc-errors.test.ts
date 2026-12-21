import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";

// An error a WorkerEntrypoint's method throws reaches its caller as workerd's serialization
// leaves it (legacy_error_serialization, the default before 2026-04-21): the standard error type
// by its name, its message, and none of its own properties. So it does through `ctx.exports`,
// and from a Worker Loader's loaded Worker, which runs in an isolate of its own
// (statewalker/cellb.dev#274: isolation-api, judged by workerd).
async function run(index: string): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(join(tmpdir(), "rpc-errors-"));
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "s",
      main: "index.js",
      compatibility_date: "2026-01-01",
      worker_loaders: [{ binding: "LOADER" }],
    }),
  );
  writeFileSync(join(dir, "index.js"), index);
  const { runtime } = await loadNodeProject(dir, {
    openSql: nodeSqliteOpener(),
    files: new MemFilesApi(),
  });
  try {
    return (await (await runtime.fetch(new Request("http://s/"))).json()) as Record<
      string,
      unknown
    >;
  } finally {
    await runtime.close();
  }
}

const SHOW =
  "const show = (e) => ({ name: e.name, message: e.message, code: e.code ?? null, ctor: e.constructor.name });";

describe("P274 errors across a WorkerEntrypoint's RPC", () => {
  it("drop their own properties through ctx.exports", async () => {
    const out = await run(`import { WorkerEntrypoint } from "cloudflare:workers";
      ${SHOW}
      export class Svc extends WorkerEntrypoint {
        fail() { throw Object.assign(new RangeError("refused"), { code: "E_REFUSED" }); }
      }
      export default { async fetch(req, env, ctx) {
        try { await ctx.exports.Svc.fail(); return Response.json({ threw: false }); }
        catch (e) { return Response.json(show(e)); }
      } };`);
    expect(out).toEqual({ name: "RangeError", message: "refused", code: null, ctor: "RangeError" });
  }, 30_000);

  it("drop their own properties from a loaded Worker", async () => {
    const child = `import { WorkerEntrypoint } from "cloudflare:workers";
      export class Probe extends WorkerEntrypoint {
        fail() { throw Object.assign(new RangeError("refused"), { code: "E_REFUSED" }); }
      }
      export default { fetch() { return new Response("ok"); } };`;
    const out = await run(`${SHOW}
      export default { async fetch(req, env) {
        const w = env.LOADER.get("p1", () => ({ compatibilityDate: "2026-01-01", mainModule: "c.js", modules: { "c.js": ${JSON.stringify(child)} } }));
        try { await w.getEntrypoint("Probe").fail(); return Response.json({ threw: false }); }
        catch (e) { return Response.json(show(e)); }
      } };`);
    expect(out).toEqual({ name: "RangeError", message: "refused", code: null, ctor: "RangeError" });
  }, 30_000);
});
