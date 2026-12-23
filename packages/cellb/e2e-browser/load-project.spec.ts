import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { setFixedTimes } from "../conformance/asset-times.ts";
import { goldenDir } from "../conformance/scenarios.ts";
import { buildProject } from "../src/project/build.ts";
import { files as helloHono } from "../test/fixtures/hello-hono-sources.ts";

// loadProject from @statewalker/cellb/browser (#67): `cellb build` writes a folder into the dev
// server's public/ directory, and a Dedicated Worker loads it by URL.
const PKG = resolve(import.meta.dirname, "..");
const PUBLIC = join(PKG, "e2e-browser/pages/public/built");

const built: string[] = [];
test.afterEach(() => {
  for (const out of built.splice(0)) rmSync(out, { recursive: true, force: true });
});

/**
 * Builds into the dev server's public/ directory, then waits until the server serves every file
 * it wrote. Vite learns of new public files through its file watcher: until it has, a request for
 * one falls through to the SPA fallback (index.html), and the load fails with `"<!doctype "... is
 * not valid JSON` (statewalker/cellb.dev#212).
 */
async function build(page: import("@playwright/test").Page, name: string, dir: string) {
  // A folder of its own per run: repeated or parallel runs never build into one another's.
  const project = `${name}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const out = join(PUBLIC, project);
  built.push(out);
  await buildProject(resolve(PKG, dir), out);
  const files: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(out);
  for (const file of files) {
    const url = `/built/${project}/${relative(out, file).split("\\").join("/")}`;
    const size = statSync(file).size;
    await expect
      .poll(async () => (await (await page.request.get(url)).body()).length, {
        message: `the dev server serves ${url}`,
        timeout: 15_000,
      })
      .toBe(size);
  }
  return `/built/${project}/`;
}

type Run = { status: number; type: string | null; etag: string | null; body: string }[];
type Source = string | { sources: [string, string][]; compile?: "bundle" | "site" };
async function load(
  page: import("@playwright/test").Page,
  source: Source,
  runs: string[][],
  options: { format?: "celld" | "workerd" } = {},
) {
  await page.goto("/load-project/");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const data = `load-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const job = typeof source === "string" ? { url: source } : source;
  const r = await page.evaluate((a) => (window as any).__loadProject(a), {
    ...job,
    ...options,
    data,
    runs,
  });
  expect(r.ok, r.error).toBe(true);
  return { ...r, data } as { name: string; unsupported: string[]; out: Run[]; data: string };
}

test("a built counter: cells kept in OPFS under `data` across loads", async ({ page }) => {
  const url = await build(page, "counter", "conformance/celld-examples/counter");
  const r = await load(page, url, [
    ["/?name=alpha", "/?name=alpha", "/?name=beta"],
    ["/?name=alpha"],
  ]);
  expect(r.name).toBe("counter");
  expect(r.unsupported).toEqual([]);
  const n = (run: Run) => run.map((x) => JSON.parse(x.body).n);
  expect(n(r.out[0])).toEqual([1, 2, 1]);
  expect(n(r.out[1])).toEqual([3]);
});

/** The OPFS pool `pool`'s slots: SQLite WASM keeps them in `.<pool>/.opaque`. */
const slots = (page: import("@playwright/test").Page, pool: string) =>
  page.evaluate(async (name) => {
    const root = await navigator.storage.getDirectory();
    const dir = await (await root.getDirectoryHandle(`.${name}`)).getDirectoryHandle(".opaque");
    let count = 0;
    for await (const _ of (dir as unknown as { values(): AsyncIterable<unknown> }).values())
      count++;
    return count;
  }, pool);

// statewalker/cellb.dev#468: making a fresh pool's slots is most of a project's start in a tab
// (64 slots took ~130 ms more than 16). The pool starts small and grows as cells open
// (sahpoolOpener's `room` and its growth ahead of need), so a first load makes no 64 slots.
test("a fresh project's OPFS pool starts small and grows as its cells open", async ({ page }) => {
  const url = await build(page, "counter", "conformance/celld-examples/counter");
  const names = Array.from({ length: 24 }, (_, i) => `/?name=c${i}`);
  const r = await load(page, url, [["/?name=alpha"], names]);
  const n = (run: Run) => run.map((x) => JSON.parse(x.body).n);
  expect(n(r.out[0])).toEqual([1]);
  expect(n(r.out[1])).toEqual(names.map(() => 1));
  // After one load with one cell: fewer than the 64 a pool used to start with.
  const first = await load(page, url, [["/?name=alpha"]]);
  expect(await slots(page, first.data)).toBeLessThan(64);
  // 25 cells opened: the pool grew past its first size, a slot for each database and journal.
  expect(await slots(page, r.data)).toBeGreaterThanOrEqual(2 * 25);
});

// Judged by the scenario's own golden (goldenDir: workerd serve's since assets-api moved to
// workerd's router, which answers `/about/` with a 307 to `/about` where celld answers 299).
// Built from a copy at the corpus's asset time, as workerd serve recorded it (asset-times.ts):
// the folder's cellb.json keeps that time, so its ETags over HTTP are the recording's.
test("a built project with assets answers as its scenario's judge does", async ({ page }) => {
  const copy = mkdtempSync(join(tmpdir(), "assets-api-"));
  built.push(copy);
  cpSync(join(PKG, "conformance/projects/assets-api"), copy, { recursive: true });
  setFixedTimes(copy);
  const url = await build(page, "assets-api", copy);
  const golden = JSON.parse(
    readFileSync(join(PKG, `conformance/${goldenDir("assets-api")}/assets-api.json`), "utf8"),
  ).transcript.filter((s: { request?: string }) => s.request?.startsWith("GET "));
  const paths = [...new Set<string>(golden.map((s: { request: string }) => s.request.slice(4)))]
    .filter((p) => !p.includes(" "))
    .slice(0, 6);
  const r = await load(page, url, [paths]);
  for (const [i, path] of paths.entries()) {
    const want = golden.find((s: { request: string }) => s.request === `GET ${path}`);
    expect(r.out[0][i].status, path).toBe(want.status);
    expect(r.out[0][i].etag, path).toBe(want.headers.etag);
  }
});

test("a built project importing .wasm, Text and Data files", async ({ page }) => {
  const url = await build(page, "wasm-modules", "test/fixtures/wasm-modules");
  const r = await load(page, url, [["/?a=2&b=40"]]);
  expect(r.out[0][0].status).toBe(200);
  expect(JSON.parse(r.out[0][0].body)).toEqual({
    sum: 42,
    module: true,
    sameModuleRule: 42,
    greeting: "hello from a Text rule\n",
    data: [1, 2, 3, 255],
  });
});

test("Worker Loader code runs in the package's own isolate worker", async ({ page }) => {
  const url = await build(page, "isolation-api", "conformance/projects/isolation-api");
  const golden = JSON.parse(
    readFileSync(
      join(PKG, "conformance", goldenDir("isolation-api"), "isolation-api.json"),
      "utf8",
    ),
  ).transcript;
  const r = await load(page, url, [["/"]]);
  expect(r.out[0][0].status).toBe(200);
  expect(JSON.parse(r.out[0][0].body)).toEqual(golden[0].body);
});

test("a loaded Worker that replaces postMessage and location keeps answering from its isolate", async ({
  page,
}) => {
  const url = await build(page, "isolate-globals", "e2e-browser/projects/isolate-globals");
  const r = await load(page, url, [["/"]]);
  expect(r.out[0][0].status).toBe(200);
  expect(JSON.parse(r.out[0][0].body)).toEqual({
    taken: "taken",
    pings: [
      { n: 1, href: "https://example.test/" },
      { n: 2, href: "https://example.test/" },
    ],
  });
});

test("a loaded Worker's WebCrypto takes an algorithm's `undefined` members as absent", async ({
  page,
}) => {
  const url = await build(page, "isolate-webcrypto", "e2e-browser/projects/isolate-webcrypto");
  const r = await load(page, url, [["/"]]);
  expect(r.out[0][0]).toMatchObject({ status: 200, body: "19" });
});

test("an exception a loaded Worker's timer throws stays in its isolate, which lives on", async ({
  page,
}) => {
  const url = await build(page, "isolate-uncaught", "e2e-browser/projects/isolate-uncaught");
  const r = await load(page, url, [["/"]]);
  expect(r.out[0][0].status).toBe(200);
  expect(JSON.parse(r.out[0][0].body)).toEqual({ first: "1", second: "2" });
});

test("a deleted facet of a loaded class starts empty again, in workerd's storage format", async ({
  page,
}) => {
  const url = await build(
    page,
    "isolate-facet-delete",
    "e2e-browser/projects/isolate-facet-delete",
  );
  for (const format of ["workerd", "celld"] as const) {
    const r = await load(page, url, [["/"]], { format });
    expect(r.out[0][0].status, format).toBe(200);
    expect(JSON.parse(r.out[0][0].body), format).toEqual([1, 2, 1]);
  }
});

// statewalker/cellb.dev#646: an isolate's OPFS pool was named after the loaded code's id.
test("a facet of loaded code keeps its data when its code changes", async ({ page }) => {
  const url = await build(page, "isolate-facet-code", "e2e-browser/projects/isolate-facet-code");
  for (const format of ["workerd", "celld"] as const) {
    const r = await load(
      page,
      url,
      [
        // another loaded Worker, another class name, back to the first, and a second facet
        ["/v1/App/a", "/v2/App/a", "/v2/Renamed/a", "/v1/App/a", "/v1/App/b", "/v2/App/b"],
        ["/v3/App/a", "/v3/App/b"],
      ],
      { format },
    );
    const n = (run: Run) =>
      run.map((x) => {
        const { version, n, inner } = JSON.parse(x.body);
        return [version, n, inner];
      });
    expect(n(r.out[0]), format).toEqual([
      ["v1", 1, 1],
      ["v2", 2, 2],
      ["v2", 3, 3],
      ["v1", 4, 4],
      ["v1", 1, 1],
      ["v2", 2, 2],
    ]);
    // after a reload, on new code
    expect(n(r.out[1]), format).toEqual([
      ["v3", 5, 5],
      ["v3", 3, 3],
    ]);
  }
});

// The isolate an object's facet ran in keeps no hold of its pool once the object is reset.
test("a facet of loaded code keeps its data when its object resets and its code changes", async ({
  page,
}) => {
  const url = await build(page, "isolate-facet-code", "e2e-browser/projects/isolate-facet-code");
  const r = await load(page, url, [
    ["/v1/App/a", "/reset", "/v2/App/a", "/reset", "/v2/App/a", "/v1/App/a"],
  ]);
  expect(r.out[0].map((x) => x.body)).toEqual([
    JSON.stringify({ version: "v1", n: 1, inner: 1 }),
    "reset",
    JSON.stringify({ version: "v2", n: 2, inner: 2 }),
    "reset",
    JSON.stringify({ version: "v2", n: 3, inner: 3 }),
    JSON.stringify({ version: "v1", n: 4, inner: 4 }),
  ]);
});

test("an import() in code a loaded Worker builds with Function resolves against its modules", async ({
  page,
}) => {
  const url = await build(page, "function-import", "e2e-browser/projects/function-import");
  const r = await load(page, url, [["/"]]);
  expect(r.out[0][0].status).toBe(200);
  expect(JSON.parse(r.out[0][0].body)).toEqual({
    byUrl: "index+dep",
    named: 42,
    relative: "one",
    plain: "one",
    isFunction: true,
    missing: 'No such module "./absent.js" (imported from "main.js")',
  });
});

// A project's sources in a FilesApi (#72), compiled in the browser: `bundle` (webrun-bundler on
// esbuild-wasm, one ES module) and `site` (modules served by the page's ServiceWorker).

/** A source folder's files, as the page sends them to the worker: path, base64. */
function sources(dir: string): [string, string][] {
  const root = join(PKG, dir);
  const out: [string, string][] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push([`/${relative(root, full)}`, readFileSync(full).toString("base64")]);
    }
  };
  walk(root);
  return out;
}

test("sources without `compile` are refused, naming it", async ({ page }) => {
  await page.goto("/load-project/");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const r = await page.evaluate((a) => (window as any).__loadProject(a), {
    sources: sources("conformance/celld-examples/counter"),
    data: "unused",
    runs: [[]],
  });
  expect(r.ok).toBe(false);
  expect(r.error).toContain("pass `compile` to load a source folder");
});

for (const compile of ["bundle", "site"] as const) {
  test.describe(`compile: ${compile}`, () => {
    test("a counter from its sources: cells kept in OPFS across loads", async ({ page }) => {
      const r = await load(
        page,
        { sources: sources("conformance/celld-examples/counter"), compile },
        [["/?name=alpha", "/?name=alpha", "/?name=beta"], ["/?name=alpha"]],
      );
      expect(r.name).toBe("counter");
      const n = (run: Run) => run.map((x) => JSON.parse(x.body).n);
      expect(n(r.out[0])).toEqual([1, 2, 1]);
      expect(n(r.out[1])).toEqual([3]);
    });

    test("a project with assets answers as its `cellb build` folder does", async ({ page }) => {
      const paths = ["/", "/about", "/api/x", "/via-binding", "/missing"];
      const url = await build(page, `assets-api-${compile}`, "conformance/projects/assets-api");
      const built = await load(page, url, [paths]);
      const r = await load(page, { sources: sources("conformance/projects/assets-api"), compile }, [
        paths,
      ]);
      for (const [i, path] of paths.entries())
        expect([r.out[0][i].status, r.out[0][i].body], path).toEqual([
          built.out[0][i].status,
          built.out[0][i].body,
        ]);
    });

    test("nodejs_compat answers as its `cellb build` folder does", async ({ page }) => {
      const url = await build(page, `node-compat-${compile}`, "conformance/projects/node-compat");
      const built = await load(page, url, [["/"]]);
      const r = await load(
        page,
        { sources: sources("conformance/projects/node-compat"), compile },
        [["/"]],
      );
      expect(r.out[0][0].status).toBe(200);
      // randomUUID and timings differ between runs: compare what is deterministic.
      const pick = (body: string) => {
        const { buffer, crypto, events, path } = JSON.parse(body);
        return { buffer, crypto, events, path };
      };
      expect(pick(r.out[0][0].body)).toEqual(pick(built.out[0][0].body));
    });
  });
}

test("the hello-hono fixture, bundled with its npm packages", async ({ page }) => {
  test.setTimeout(120_000);
  // Its packages come from the npm registry: offline (a sandbox whose browser has no network),
  // test/p41-load-sources.test.ts covers the same bundle on Node.
  await page.goto("/load-project/");
  const online = await page.evaluate(() =>
    fetch("https://registry.npmjs.org/hono", { method: "HEAD" }).then(
      (r) => r.ok,
      () => false,
    ),
  );
  test.skip(!online, "the browser cannot reach registry.npmjs.org");
  const files = Object.entries(helloHono).map(
    ([path, text]) => [`/${path}`, Buffer.from(text).toString("base64")] as [string, string],
  );
  const r = await load(page, { sources: files, compile: "bundle" }, [
    ["/", "/hello/ada", "/hello/ada"],
  ]);
  expect(r.out[0][0].body).toBe("Try /hello/your-name");
  expect(r.out[0].slice(1).map((x) => JSON.parse(x.body).visits)).toEqual([1, 2]);
});

// statewalker/cellb.dev#396: Astro's Cloudflare adapter declares `images` by default, and its
// /_image endpoint resizes through env.IMAGES. In a tab, the transforms run on OffscreenCanvas.
test("env.IMAGES: info() and transforms (OffscreenCanvas) in the project's worker", async ({
  page,
}) => {
  const url = await build(page, "images-binding", "e2e-browser/projects/images-binding");
  const r = await load(page, url, [["/info", "/webp", "/rotate-png", "/not-image"]]);
  expect(r.unsupported).toEqual([]);
  const [info, webp, rotated, notImage] = r.out[0].map((x) => JSON.parse(x.body));
  expect(info).toMatchObject({ format: "image/png", width: 40, height: 20 });
  expect(webp).toMatchObject({
    type: "image/webp",
    info: { format: "image/webp", width: 10, height: 5 },
  });
  expect(rotated).toMatchObject({ format: "image/png", width: 20, height: 40 });
  expect(notImage).toMatchObject({ code: 9412 });
  expect(notImage.message).toMatch(/^IMAGES_TRANSFORM_ERROR 9412: /);
});
