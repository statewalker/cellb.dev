import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProject } from "@statewalker/cellb/node";
import { afterEach, describe, expect, test } from "vitest";

// statewalker/cellb.dev#646: an object that resets ends its facets that run in isolates, and its
// next instance starts its facets once those isolates let the databases go. An isolate that never
// answers (its code does not yield) holds that up for a moment only.

const HOST = `
import { DurableObject } from "cloudflare:workers";
const code = (version) => \`
import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  bump() {
    const n = (this.ctx.storage.kv.get("n") ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    return "\${version}:" + n;
  }
  spin() { for (;;) {} }
}\`;
export class Host extends DurableObject {
  run(version, name, method) {
    const loaded = this.env.LOADER.get(version, () => ({
      compatibilityDate: "2026-01-01", mainModule: "app.js", modules: { "app.js": code(version) },
    }));
    return this.ctx.facets.get(name, () => ({ class: loaded.getDurableObjectClass("App") }))[method]();
  }
  // Starts a call that never returns, and does not wait for it.
  spin(version, name) { this.run(version, name, "spin").catch(() => {}); return "spinning"; }
  reset() { this.ctx.abort("reset"); }
}
export default {
  async fetch(request, env, ctx) {
    const [, method, ...args] = new URL(request.url).pathname.split("/");
    try { return new Response(await ctx.exports.Host.getByName("h")[method](...args)); }
    catch (e) { return new Response(e.message); }
  },
};`;

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

async function start() {
  const dir = mkdtempSync(join(tmpdir(), "p646-"));
  writeFileSync(join(dir, "worker.js"), HOST);
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "p646",
      main: "worker.js",
      compatibility_date: "2026-01-01",
      worker_loaders: [{ binding: "LOADER" }],
      migrations: [{ tag: "v1", new_sqlite_classes: ["Host"] }],
    }),
  );
  const project = await loadProject(dir, { data: mkdtempSync(join(tmpdir(), "p646-data-")) });
  cleanup.push(() => project.close());
  return async (path: string) => (await project.fetch(new Request(`http://h/${path}`))).text();
}

describe("an object with facets of loaded code resets", () => {
  test("its next instance runs them on their data, in the same code or new", async () => {
    const get = await start();
    expect(await get("run/v1/a/bump")).toBe("v1:1");
    expect(await get("reset")).toBe("reset");
    expect(await get("run/v2/a/bump")).toBe("v2:2");
    expect(await get("reset")).toBe("reset");
    expect(await get("run/v2/a/bump")).toBe("v2:3");
    // Running already, so its class is not asked again.
    expect(await get("run/v1/a/bump")).toBe("v2:4");
  });

  test("code that never yields does not hold up its other facets, or new code", async () => {
    const get = await start();
    expect(await get("run/v1/a/bump")).toBe("v1:1");
    expect(await get("spin/v1/a")).toBe("spinning");
    await new Promise((r) => setTimeout(r, 200)); // the call reaches the isolate
    expect(await get("reset")).toBe("reset");
    expect(await get("run/v2/b/bump")).toBe("v2:1");
    expect(await get("run/v2/a/bump")).toBe("v2:2");
  }, 15_000);
});
