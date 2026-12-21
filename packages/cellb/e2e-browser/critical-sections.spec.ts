import { expect, test } from "@playwright/test";

// blockConcurrencyWhile() in a browser, which has no async context of its own (Chromium has no
// AsyncContext): sibling sections run one after another and a nested one inside its parent
// (statewalker/cellb.dev#346), and a timer set outside an open section fires once it has ended
// (statewalker/cellb.dev#518), with native awaits (async stack traces) and with nodejs_compat's
// lowered ones (the async_hooks polyfill's frames) alike.
const WORKER = `import { DurableObject } from "cloudflare:workers";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export class O extends DurableObject {
  async siblings() {
    const log = [];
    await Promise.all([
      this.ctx.blockConcurrencyWhile(async () => {
        log.push("a-start");
        await sleep(20);
        await this.ctx.blockConcurrencyWhile(async () => {
          await sleep(1);
          log.push("a-nested");
        });
        log.push("a-end");
      }),
      this.ctx.blockConcurrencyWhile(async () => {
        log.push("b-start");
        await sleep(5);
        log.push("b-end");
      }),
    ]);
    return log;
  }
  async timers() {
    const events = [];
    const outer = new Promise((r) => setTimeout(() => { events.push("timeout"); r(); }, 10));
    const waited = scheduler.wait(10).then(() => events.push("scheduler.wait"));
    await this.ctx.blockConcurrencyWhile(async () => {
      await sleep(100);
      events.push("critical section");
    });
    await Promise.all([outer, waited]);
    return events;
  }
}
export default {
  async fetch(req, env) {
    const o = env.NS.getByName(new URL(req.url).pathname);
    return Response.json(new URL(req.url).pathname === "/siblings" ? await o.siblings() : await o.timers());
  },
};`;

const b64 = (s: string) => Buffer.from(s).toString("base64");
const project = (flags: string[]): [string, string][] => [
  [
    "/wrangler.jsonc",
    b64(
      JSON.stringify({
        name: "critical-sections",
        main: "index.js",
        compatibility_date: "2026-01-01",
        compatibility_flags: flags,
        durable_objects: { bindings: [{ name: "NS", class_name: "O" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["O"] }],
      }),
    ),
  ],
  ["/index.js", b64(WORKER)],
];

for (const flags of [[], ["nodejs_compat"]]) {
  test(`sections and timers wait as workerd's (flags: ${flags.join(",") || "none"})`, async ({
    page,
  }) => {
    await page.goto("/load-project/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const data = `cs-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const r = await page.evaluate((a) => (window as any).__loadProject(a), {
      sources: project(flags),
      compile: "bundle",
      data,
      runs: [["/siblings", "/timers"]],
    });
    expect(r.ok, r.error).toBe(true);
    const [siblings, timers] = r.out[0].map((x: { body: string }) => JSON.parse(x.body));
    expect(siblings).toEqual(["a-start", "a-nested", "a-end", "b-start", "b-end"]);
    expect(timers).toEqual(["critical section", "timeout", "scheduler.wait"]);
  });
}
