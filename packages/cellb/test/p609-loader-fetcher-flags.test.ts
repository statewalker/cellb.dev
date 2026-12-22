import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { projectDir } from "../conformance/projects.js";
import { alignDocumentedDifferences, runScenario, scenarios } from "../conformance/scenarios.js";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";
import { nodeScenarioTarget } from "./node-scenario-target.js";

// A Fetcher a Worker Loader's code calls (one its loader gave it, its own `ctx.exports`) builds
// the request and follows its redirects under the loaded code's own date and flags, as workerd's
// Fetcher does in the calling isolate (statewalker/cellb.dev#609); what the loader's Fetchers and
// entrypoints throw reaches the loaded code of its class. P09 runs `loader-fetcher-flags`
// (recorded through Miniflare) with loaded code in isolates of its own; here it runs in its
// loader's realm, and a Durable Object stub crosses into an isolate.

const golden = (name: string) =>
  JSON.parse(readFileSync(join(__dirname, `../conformance/golden-workerd/${name}.json`), "utf8"))
    .transcript;

async function run(index: string, where: object = {}): Promise<unknown> {
  const dir = mkdtempSync(join(tmpdir(), "p609-"));
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "s",
      main: "index.js",
      compatibility_date: "2026-01-01",
      worker_loaders: [{ binding: "LOADER" }],
      durable_objects: { bindings: [{ name: "NS", class_name: "Far" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Far"] }],
    }),
  );
  writeFileSync(join(dir, "index.js"), index);
  const { runtime } = await loadNodeProject(dir, {
    openSql: nodeSqliteOpener(),
    files: new MemFilesApi(),
    ...where,
  });
  try {
    return await (await runtime.fetch(new Request("http://s/"))).json();
  } finally {
    await runtime.close();
  }
}

// The loader's Durable Object answers a redirect; loaded code with `fetch_redirect_error` asks
// for `redirect: "error"` through a stub its loader gave it, and through one its loader's
// entrypoint returns (called on the RpcPromise, and awaited). Without the flag its Request refuses
// the mode. The error's stack shows none of the host's frames (its file paths).
const OBJECT_PROJECT = (
  flags: string[],
) => `import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
export class Svc extends WorkerEntrypoint {
  object() {
    return this.env.NS.getByName("a");
  }
}
export class Far extends DurableObject {
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/to") return new Response(null, { status: 301, headers: { location: "/echo" } });
    return new Response("echo " + url.pathname);
  }
}
const child = \`const seen = (p) => p.then(
  async (r) => r.status + " " + (await r.text()),
  (e) => e.constructor.name + ": " + e.message + (/workers-fetch/.test(e.stack) ? " (host frames)" : ""),
);
export default {
  async fetch(req, env) {
    return Response.json({
      given: await seen(env.OBJ.fetch("http://x/to", { redirect: "error" })),
      piped: await seen(env.SVC.object().fetch("http://x/to", { redirect: "error" })),
      awaited: await seen((await env.SVC.object()).fetch("http://x/to", { redirect: "error" })),
      followed: await seen(env.OBJ.fetch("http://x/to")),
    });
  },
};\`;
export default {
  async fetch(req, env, ctx) {
    const w = env.LOADER.get("o", () => ({
      compatibilityDate: "2026-01-01",
      compatibilityFlags: ${JSON.stringify(flags)},
      mainModule: "c.js",
      modules: { "c.js": child },
      env: { OBJ: env.NS.getByName("a"), SVC: ctx.exports.Svc({ props: {} }) },
    }));
    return w.getEntrypoint().fetch("http://child/");
  },
};`;

describe("P609 a loaded Worker's Fetchers follow its own flags", () => {
  it("loader-fetcher-flags, its code loaded into its loader's realm", async () => {
    const name = "loader-fetcher-flags";
    const t = await nodeScenarioTarget(projectDir(name), "http://127.0.0.1:18701", {
      isolatedModules: undefined,
    });
    const transcript = await runScenario(t, scenarios[name]);
    expect(alignDocumentedDifferences(transcript, golden(name))).toEqual(golden(name));
  }, 60_000);

  it("a Durable Object stub its loader gives it, in its isolate", async () => {
    const refusedRedirect =
      'TypeError: Received a redirect response with redirect mode set to "error".';
    expect(await run(OBJECT_PROJECT(["fetch_redirect_error"]))).toEqual({
      given: refusedRedirect,
      piped: refusedRedirect,
      awaited: refusedRedirect,
      followed: "200 echo /echo",
    });
    const refusedMode =
      'TypeError: Invalid redirect value. Use "follow" or "manual". To use "error", enable the fetch_redirect_error compatibility flag.';
    expect(await run(OBJECT_PROJECT([]))).toEqual({
      given: refusedMode,
      piped: refusedMode,
      awaited: refusedMode,
      followed: "200 echo /echo",
    });
  }, 60_000);

  // The loader's entrypoint throws; the loaded code gets the error as workerd tunnels it
  // (legacy_error_serialization): its class and message, `remote`, not its own `code` (a
  // DOMException's is its name's), and a stack of its header alone, none of the loader's frames.
  it.each([
    ["new RangeError('refused')", ["RangeError", "RangeError", "refused", true], null],
    [
      "Object.assign(new TypeError('bad'), { code: 'E_BAD' })",
      ["TypeError", "TypeError", "bad", true],
      null,
    ],
    [
      "new DOMException('gone', 'NotFoundError')",
      ["DOMException", "NotFoundError", "gone", true],
      8,
    ],
  ])(
    "an error its loader's entrypoint throws, %s, keeps its class",
    async (thrown, expected, code) => {
      const child = `export default {
      async fetch(req, env) {
        try {
          await env.SVC.fail();
          return Response.json("no error");
        } catch (e) {
          return Response.json({
            seen: [e.constructor.name, e.name, e.message, e.remote ?? null],
            code: e.code ?? null,
            stack: String(e.stack),
          });
        }
      },
    };`;
      const out = (await run(`import { WorkerEntrypoint } from "cloudflare:workers";
      export class Far {}
      export class Svc extends WorkerEntrypoint {
        fail() { return throwOnTheLoader(); }
      }
      function throwOnTheLoader() { throw ${thrown}; }
      export default { async fetch(req, env, ctx) {
        const w = env.LOADER.get("e", () => ({
          compatibilityDate: "2026-01-01",
          mainModule: "c.js",
          modules: { "c.js": ${JSON.stringify(child)} },
          env: { SVC: ctx.exports.Svc({ props: {} }) },
        }));
        return w.getEntrypoint().fetch("http://child/");
      } };`)) as { seen: unknown[]; code: unknown; stack: string };
      expect(out.seen).toEqual(expected);
      expect(out.code).toBe(code);
      expect(out.stack).not.toContain("throwOnTheLoader");
    },
    60_000,
  );
});
