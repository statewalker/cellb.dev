import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { projectForSite } from "../conformance/browser-bundle.ts";
import {
  alignBrowserDifferences,
  alignDocumentedDifferences,
  goldenDir,
  scenarios,
} from "../conformance/scenarios.ts";
import {
  ASYNC_CONTEXT_CONFIG,
  ASYNC_CONTEXT_WORKER,
  expectedSeen,
} from "../test/async-context-worker.ts";
import { startReferenceServer } from "../test/ws-reference-server.ts";

// The conformance projects served by an IN-BROWSER HTTP SERVER: the page mounts a
// webrun-site-builder handler (sources compiled to ESM by webrun-modules) with
// webrun-site-host in the ServiceWorker; a Dedicated Worker `import()`s the code from those
// URLs and runs it on cellb; the Worker Loader uploads loaded code to the same server.
// Results must equal the transcripts and logs their judge recorded (scenarios.ts's `judge`:
// workerd serve, workerd through Miniflare, or celld 0.6.3 where workerd cannot run the project).
const golden = (name: string) =>
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, `../conformance/${goldenDir(name)}/${name}.json`),
      "utf8",
    ),
  );

for (const name of Object.keys(scenarios)) {
  const s = scenarios[name];
  const wait =
    (s.settleMs ?? 1500) + s.steps.reduce((n, st) => n + ("waitMs" in st ? st.waitMs : 0), 0);
  test(name, async ({ page }) => {
    test.skip(!!s.knownGap, `known gap: ${s.knownGap}`);
    test.fail(!!(s.browserGap ?? s.siteGap), `browser gap: ${s.browserGap ?? s.siteGap}`);
    test.setTimeout(wait + 60_000);
    await checkOnSite(page, name);
  });
}

// A loaded Worker in the site project's realm (no isolates) still has its own `Cloudflare`, its
// modules' own `import.meta` and workerd's `require()` (statewalker/cellb.dev#559, #562).
for (const name of ["wd-loader-require", "wd-loader-meta"])
  test(`${name} — loaded into the project's realm`, async ({ page }) => {
    test.setTimeout(60_000);
    await checkOnSite(page, name, true);
  });

/**
 * Runs a scenario on a site and compares it, its logs too, with its recording; with `noIsolate`
 * the Workers it loads run in the project's realm instead of isolates.
 */
async function checkOnSite(page: Page, name: string, noIsolate?: boolean) {
  const s = scenarios[name];
  const ref = s.wsServer ? await startReferenceServer() : undefined;
  try {
    await page.goto("/site-projects/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const r = await page.evaluate((job) => (window as any).__runOnSite(job), {
      ...projectForSite(name),
      scenario: name,
      wsServer: ref ? `ws://127.0.0.1:${ref.port}` : undefined,
      noIsolate,
    });
    expect(r.ok, r.error).toBe(true);
    if (r.moduleUrl)
      expect(r.moduleUrl).toMatch(/^http:\/\/localhost:\d+\/site-[^/]+\/modules\/~\//);
    const expected = golden(name);
    const aligned = alignDocumentedDifferences(r.transcript, expected.transcript);
    expect(alignBrowserDifferences(aligned, expected.transcript)).toEqual(expected.transcript);
    if (expected.logs) expect(r.logs).toEqual(expected.logs);
  } finally {
    await ref?.close();
  }
}

// Code a Worker Loader loads into the site's own realm (no isolate) reads its own date and flags
// too (statewalker/cellb.dev#554): its `Request`, `Response` and `fetch()`, its `process`,
// `Buffer` and `global`. (wd-worker-loader's `abortIsolate()` needs an isolate.)
for (const name of [
  "loader-own-classes",
  "loader-fetcher-flags",
  "fetcher-encoded-loader",
  "wd-worker-loader-gc",
])
  test(`${name}, its code loaded into the site's realm`, async ({ page }) => {
    const s = scenarios[name];
    test.skip(!!s.knownGap, `known gap: ${s.knownGap}`);
    test.fail(!!(s.browserGap ?? s.siteGap), `browser gap: ${s.browserGap ?? s.siteGap}`);
    await page.goto("/site-projects/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const r = await page.evaluate((job) => (window as any).__runOnSite(job), {
      ...projectForSite(name),
      scenario: name,
      noIsolate: true,
    });
    expect(r.ok, r.error).toBe(true);
    const expected = golden(name);
    const aligned = alignDocumentedDifferences(r.transcript, expected.transcript);
    expect(alignBrowserDifferences(aligned, expected.transcript)).toEqual(expected.transcript);
  });

// A project on a site gets its own `env` and `exports` from `cloudflare:workers` (at load too)
// and `cloudflare:email`. A Worker it loads into an isolate gets its own; one loaded into the
// project's realm shares the realm's module registry, and gets empty ones.
const SITE_ENV_WORKER = `
import { DurableObject, env, exports } from "cloudflare:workers";
import * as cf from "cloudflare:workers";
import { EmailMessage } from "cloudflare:email";
const atLoad = env.GREETING;
export class Box extends DurableObject { hi() { return "box " + env.GREETING; } }
export default {
  async fetch(req, e) {
    if (new URL(req.url).pathname === "/loaded") {
      const w = e.LOADER.get("w1", () => ({
        compatibilityDate: "2026-10-01",
        mainModule: "w.js",
        modules: {
          "w.js": 'import { WorkerEntrypoint, env, exports } from "cloudflare:workers";' +
            "export class Echo extends WorkerEntrypoint {}" +
            "export default { fetch() { return Response.json({ env: Object.keys(env), exports: Object.keys(exports) }); } };",
        },
        env: { NAME: "w1" },
      }));
      return w.getEntrypoint().fetch(req);
    }
    let email;
    try { new EmailMessage("a@x", "b@x", "raw"); } catch (err) { email = err.message; }
    return Response.json({
      atLoad,
      now: env.GREETING,
      namespace: cf.env.GREETING,
      viaExports: await exports.Box.getByName("a").hi(),
      email,
    });
  },
};
`;
for (const noIsolate of [false, true])
  test(`a site's project has its own env and exports; loaded Workers ${noIsolate ? "in its realm do not" : "in isolates too"}`, async ({
    page,
  }) => {
    const config = {
      name: "site-env",
      main: "index.js",
      vars: { GREETING: "hi" },
      worker_loaders: [{ binding: "LOADER" }],
      durable_objects: { bindings: [{ name: "BOX", class_name: "Box" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Box"] }],
    };
    const b64 = (s: string) => Buffer.from(s).toString("base64");
    await page.goto("/site-projects/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const r = await page.evaluate((job) => (window as any).__runOnSite(job), {
      name: "site-env",
      scenario: "",
      config,
      files: [
        ["/index.js", b64(SITE_ENV_WORKER)],
        ["/wrangler.json", b64(JSON.stringify(config))],
      ],
      assets: [],
      paths: ["/", "/loaded"],
      noIsolate,
    });
    expect(r.ok, r.error).toBe(true);
    expect(JSON.parse(r.answers[0])).toEqual({
      atLoad: "hi",
      now: "hi",
      namespace: "hi",
      viaExports: "box hi",
      email: "cloudflare:email is not supported by cellb",
    });
    // A loaded Worker's `exports` holds its default export too, first, as on workerd
    // (statewalker/cellb.dev#274).
    expect(JSON.parse(r.answers[1])).toEqual(
      noIsolate ? { env: [], exports: [] } : { env: ["NAME"], exports: ["default", "Echo"] },
    );
  });

// dispose() of a loaded Worker ends its Dedicated Worker (statewalker/cellb.dev#206): a Worker
// that never yields stops, its call rejects, and the disposed handle refuses later calls.
const DISPOSE_WORKER = `
export default {
  async fetch(req, env) {
    const w = env.LOADER.load({
      compatibilityDate: "2026-10-01",
      mainModule: "w.js",
      modules: {
        "w.js": 'import { WorkerEntrypoint } from "cloudflare:workers";' +
          "export default class extends WorkerEntrypoint { ping() { return 'pong'; } spin() { for (;;) {} } }",
      },
    });
    const e = w.getEntrypoint();
    const first = await e.ping();
    const spinning = e.spin().then(() => "returned", (err) => "rejected: " + err.message);
    await new Promise((r) => setTimeout(r, 100));
    w.dispose();
    const spin = await spinning;
    let after;
    try { await e.ping(); after = "answered"; } catch (err) { after = "refused: " + err.message; }
    return Response.json({ first, spin, after });
  },
};
`;
test("dispose() of a loaded Worker ends its isolate, even one that never yields", async ({
  page,
}) => {
  const config = {
    name: "site-dispose",
    main: "index.js",
    worker_loaders: [{ binding: "LOADER" }],
  };
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  await page.goto("/site-projects/");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const r = await page.evaluate((job) => (window as any).__runOnSite(job), {
    name: "site-dispose",
    scenario: "",
    config,
    files: [
      ["/index.js", b64(DISPOSE_WORKER)],
      ["/wrangler.json", b64(JSON.stringify(config))],
    ],
    assets: [],
    paths: ["/"],
    noIsolate: false,
  });
  expect(r.ok, r.error).toBe(true);
  const out = JSON.parse(r.answers[0]);
  expect(out.first).toBe("pong");
  expect(out.spin).toMatch(/^rejected: .*disposed/);
  expect(out.after).toMatch(/^refused: .*disposed/);
});

// node:async_hooks on a site: its modules' awaits are lowered as they are served, so 16 objects at
// once keep their own stores, as in a bundle (agents-sdk-host.spec) and on Node (test/p13).
test("AsyncLocalStorage on a site keeps each concurrent object's store, as on Node", async ({
  page,
}) => {
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  await page.goto("/site-projects/");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const r = await page.evaluate((job) => (window as any).__runOnSite(job), {
    name: "site-als",
    scenario: "",
    config: ASYNC_CONTEXT_CONFIG,
    files: [
      ["/index.js", b64(ASYNC_CONTEXT_WORKER)],
      ["/wrangler.json", b64(JSON.stringify(ASYNC_CONTEXT_CONFIG))],
    ],
    assets: [],
    paths: ["/", "/"],
  });
  expect(r.ok, r.error).toBe(true);
  for (const answer of r.answers) {
    const run = JSON.parse(answer);
    expect(run.outside).toBeNull();
    for (const [name, seen] of Object.entries(run.results))
      expect(seen).toEqual(expectedSeen(name));
  }
});
