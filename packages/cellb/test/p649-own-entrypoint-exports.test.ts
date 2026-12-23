import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadProject } from "../src/node.js";
import { buildProject } from "../src/project/build.js";

const project = (config: object, worker: string) => {
  const dir = mkdtempSync(join(tmpdir(), "p649-"));
  writeFileSync(join(dir, "wrangler.json"), JSON.stringify({ main: "worker.js", ...config }));
  writeFileSync(join(dir, "worker.js"), worker);
  return dir;
};
const text = async (dir: string) => {
  const p = await loadProject(dir, {});
  try {
    return await (await p.fetch(new Request("http://x/"))).text();
  } finally {
    await p.close();
  }
};

// statewalker/cellb.dev#649: a Worker's service binding to an entrypoint of its own.
describe("a service binding to the project's own entrypoint", () => {
  it("has its props and the Worker's ctx.exports, objects included", async () => {
    const dir = project(
      {
        name: "own",
        compatibility_date: "2026-01-01",
        services: [{ binding: "VENDOR", service: "own", entrypoint: "Vendor", props: { of: "a" } }],
        migrations: [{ tag: "v1", new_sqlite_classes: ["Account"] }],
      },
      `import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
       export class Account extends DurableObject { hi() { return "account"; } }
       export class Vendor extends WorkerEntrypoint {
         async open() { return this.ctx.props.of + " " + await this.ctx.exports.Account.getByName("x").hi(); }
       }
       export default { async fetch(_r, env) { return new Response(await env.VENDOR.open()); } };`,
    );
    expect(await text(dir)).toBe("a account");
  });
});

// statewalker/cellb.dev#650: nodejs_als without nodejs_compat.
describe("a project with nodejs_als alone", () => {
  const dir = () =>
    project(
      { name: "als", compatibility_date: "2025-01-01", compatibility_flags: ["nodejs_als"] },
      `import { AsyncLocalStorage } from "node:async_hooks";
       const als = new AsyncLocalStorage();
       export default { fetch: () => als.run("kept", async () => {
         await new Promise((r) => setTimeout(r, 1));
         return new Response(als.getStore());
       }) };`,
    );
  it("has node:async_hooks", async () => {
    expect(await text(dir())).toBe("kept");
  });
  it("builds for a browser", async () => {
    const out = mkdtempSync(join(tmpdir(), "p649-out-"));
    await buildProject(dir(), out);
    expect(existsSync(join(out, "worker.js"))).toBe(true);
  });
});
