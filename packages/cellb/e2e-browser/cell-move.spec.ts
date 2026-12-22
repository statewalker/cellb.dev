import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { buildProject } from "../src/project/build.ts";
import { exportCellFiles, importCellFiles } from "../src/project/cell-files.ts";
import { loadProject } from "../src/project/node-load.ts";

// #199: a project's cells move browser → Node → browser with their data: exportCells() of an
// OPFS pool, importCellFiles into a Node data directory, exportCellFiles back, importCells into a
// fresh pool. The same object (a name's idFromName) counts on across all three.
const PKG = resolve(import.meta.dirname, "..");
const COUNTER = join(PKG, "conformance/celld-examples/counter");
const PUBLIC = join(PKG, "e2e-browser/pages/public/built");

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const bytes = (s: string) => new Uint8Array(Buffer.from(s, "base64"));
type Job = {
  url: string;
  data: string;
  runs: string[][];
  importCells?: [string, string][];
  overwrite?: boolean;
  exportCells?: boolean;
};
type Result = {
  ok: boolean;
  error?: string;
  out: { body: string }[][];
  exported?: [string, string][];
};

test("cells move browser → Node → browser with their data", async ({ page }) => {
  const project = `counter-move-${Date.now().toString(36)}`;
  const out = join(PUBLIC, project);
  const dir = mkdtempSync(join(tmpdir(), "cellb-cell-move-"));
  try {
    await buildProject(COUNTER, out);
    const url = `/built/${project}/`;
    // Vite serves new public files once its watcher has seen them (statewalker/cellb.dev#212).
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((f) =>
        statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)],
      );
    for (const file of walk(out)) {
      const at = `${url}${relative(out, file).split("\\").join("/")}`;
      await expect
        .poll(async () => (await (await page.request.get(at)).body()).length, { timeout: 15_000 })
        .toBe(statSync(file).size);
    }
    await page.goto("/load-project/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const run = async (job: Job) => {
      const r = (await page.evaluate((a) => (window as any).__loadProject(a), job)) as Result;
      expect(r.ok, r.error).toBe(true);
      return r;
    };
    const n = (r: Result) => r.out.flat().map((x) => JSON.parse(x.body).n);

    // In the browser: alpha counts to 2, beta to 1.
    const tag = Date.now().toString(36);
    const first = await run({
      url,
      data: `move-a-${tag}`,
      runs: [["/?name=alpha", "/?name=alpha", "/?name=beta"]],
      exportCells: true,
    });
    expect(n(first)).toEqual([1, 2, 1]);
    const exported = first.exported ?? [];
    expect(exported.length).toBeGreaterThan(0);

    // On Node, from those files: alpha goes on at 3.
    importCellFiles(
      dir,
      exported.map(([name, b]) => [name, bytes(b)]),
    );
    const node = await loadProject(COUNTER, { data: dir });
    const on = async (path: string) =>
      JSON.parse(await (await node.fetch(new Request(`http://localhost${path}`))).text()).n;
    expect(await on("/?name=alpha")).toBe(3);
    expect(await on("/?name=beta")).toBe(2);
    await node.close();

    // Back in a fresh browser pool, from Node's files: alpha at 4, beta at 3.
    const back = exportCellFiles(dir).filter(([p]) => p.endsWith(".sqlite"));
    const second = await run({
      url,
      data: `move-b-${tag}`,
      runs: [["/?name=alpha", "/?name=beta"]],
      importCells: back.map(([p, b]) => [p, b64(b)]),
    });
    expect(n(second)).toEqual([4, 3]);

    // A pool that holds cells refuses an import unless asked to overwrite.
    const refused = (await page.evaluate((a) => (window as any).__loadProject(a), {
      url,
      data: `move-b-${tag}`,
      runs: [["/?name=alpha"]],
      importCells: back.map(([p, b]) => [p, b64(b)]),
    })) as Result;
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/already holds cells/);
    const replaced = await run({
      url,
      data: `move-b-${tag}`,
      runs: [["/?name=alpha"]],
      importCells: back.map(([p, b]) => [p, b64(b)]),
      overwrite: true,
    });
    expect(n(replaced)).toEqual([4]);
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

// Merge gate pass 1 on #259: an import is checked whole before the pool changes. More databases
// than 64 (the pool's first capacity was 64; it is 16 now, #468) import; a file that is not a database is refused with the
// pool's cells left as they were.
test("an import grows the pool for every database, and refuses a non-database before any change", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const project = `counter-many-${Date.now().toString(36)}`;
  const out = join(PUBLIC, project);
  const dir = mkdtempSync(join(tmpdir(), "cellb-cell-many-"));
  try {
    await buildProject(COUNTER, out);
    const url = `/built/${project}/`;
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((f) =>
        statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)],
      );
    for (const file of walk(out)) {
      const at = `${url}${relative(out, file).split("\\").join("/")}`;
      await expect
        .poll(async () => (await (await page.request.get(at)).body()).length, { timeout: 15_000 })
        .toBe(statSync(file).size);
    }
    // On Node: 80 names counted once each, then alpha twice.
    const node = await loadProject(COUNTER, { data: dir });
    for (let i = 0; i < 80; i++) await node.fetch(new Request(`http://localhost/?name=n${i}`));
    await node.fetch(new Request("http://localhost/?name=alpha"));
    await node.fetch(new Request("http://localhost/?name=alpha"));
    await node.close();
    const files = exportCellFiles(dir).filter(([p]) => p.endsWith(".sqlite"));
    expect(files.length).toBeGreaterThan(64);

    await page.goto("/load-project/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const data = `many-${Date.now().toString(36)}`;
    const load = (job: object) => page.evaluate((a) => (window as any).__loadProject(a), job);
    const ok = (await load({
      url,
      data,
      runs: [["/?name=alpha", "/?name=n79"]],
      importCells: files.map(([p, b]) => [p, b64(b)]),
    })) as Result;
    expect(ok.ok, ok.error).toBe(true);
    expect(ok.out.flat().map((x) => JSON.parse(x.body).n)).toEqual([3, 2]);

    const bad = (await load({
      url,
      data,
      runs: [["/?name=alpha"]],
      importCells: [["x.sqlite", b64(new Uint8Array(512))]],
      overwrite: true,
    })) as Result;
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/not an SQLite database/);
    const after = (await load({ url, data, runs: [["/?name=alpha"]] })) as Result;
    expect(after.ok, after.error).toBe(true);
    expect(after.out.flat().map((x) => JSON.parse(x.body).n)).toEqual([4]);
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

// statewalker/cellb.dev#274: in workerd's format the OPFS pool is laid out as `workerd serve
// --data-dir` (and CellB on Node) lay out a data directory: `<uniqueKey>/<id>.sqlite`, the facets'
// `<id>.<n>.sqlite` named by `<id>.facets`, the namespace's `metadata.sqlite`. The same requests
// give the same tree in the pool as on Node, and the files move either way and on. The pool's
// earlier flat names (`<storage>_<id>[_facets_<name>].sqlite`) move into the layout on first open.
test("workerd's layout: the same tree in the OPFS pool as on Node, both ways", async ({ page }) => {
  test.setTimeout(120_000);
  const FACETS = join(PKG, "conformance/projects/facet-store");
  const project = `facet-store-${Date.now().toString(36)}`;
  const out = join(PUBLIC, project);
  const nodeA = mkdtempSync(join(tmpdir(), "cellb-layout-a-"));
  const nodeB = mkdtempSync(join(tmpdir(), "cellb-layout-b-"));
  try {
    await buildProject(FACETS, out);
    const url = `/built/${project}/`;
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((f) =>
        statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)],
      );
    for (const file of walk(out)) {
      const at = `${url}${relative(out, file).split("\\").join("/")}`;
      await expect
        .poll(async () => (await (await page.request.get(at)).body()).length, { timeout: 15_000 })
        .toBe(statSync(file).size);
    }
    await page.goto("/load-project/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const run = async (job: Job & { format: string }) => {
      const r = (await page.evaluate((a) => (window as any).__loadProject(a), job)) as Result;
      expect(r.ok, r.error).toBe(true);
      return r;
    };
    const bodies = (r: Result) => r.out.flat().map((x) => JSON.parse(x.body));
    const stored = (p: string) => p.endsWith(".sqlite") || p.endsWith(".facets");
    const node = async (dir: string, paths: string[]) => {
      const p = await loadProject(FACETS, { data: dir, format: "workerd" });
      const answers = [];
      for (const path of paths)
        answers.push(await (await p.fetch(new Request(`http://localhost${path}`))).json());
      await p.close();
      return answers;
    };
    const nodeFiles = (dir: string) => exportCellFiles(dir).filter(([p]) => stored(p));
    const tag = Date.now().toString(36);

    // The same requests on Node and in a pool: the same tree.
    expect(await node(nodeA, ["/", "/"])).toEqual([
      { facet: 1, parent: 1 },
      { facet: 2, parent: 2 },
    ]);
    const tree = nodeFiles(nodeA).map(([p]) => p);
    expect(tree).toEqual([
      expect.stringMatching(/^facet-store-Parent\/[0-9a-f]{64}\.1\.sqlite$/),
      expect.stringMatching(/^facet-store-Parent\/[0-9a-f]{64}\.facets$/),
      expect.stringMatching(/^facet-store-Parent\/[0-9a-f]{64}\.sqlite$/),
      "facet-store-Parent/metadata.sqlite",
    ]);
    const first = await run({
      url,
      format: "workerd",
      data: `layout-a-${tag}`,
      runs: [["/", "/"]],
      exportCells: true,
    });
    expect(bodies(first)).toEqual([
      { facet: 1, parent: 1 },
      { facet: 2, parent: 2 },
    ]);
    const exported = (first.exported ?? []).map(([p, b]): [string, Uint8Array] => [p, bytes(b)]);
    expect(exported.map(([p]) => p)).toEqual(tree);
    // The facet tree index, byte for byte.
    const index = (files: [string, Uint8Array][]) =>
      b64(files.find(([p]) => p.endsWith(".facets"))?.[1] ?? new Uint8Array());
    expect(index(exported)).toBe(index(nodeFiles(nodeA)));

    // Pool → Node: the objects go on there, in the same tree.
    importCellFiles(nodeB, exported);
    expect(await node(nodeB, ["/"])).toEqual([{ facet: 3, parent: 3 }]);
    expect(nodeFiles(nodeB).map(([p]) => p)).toEqual(tree);

    // Node → pool: they go on in a fresh pool, the same tree again.
    const second = await run({
      url,
      format: "workerd",
      data: `layout-b-${tag}`,
      runs: [["/"]],
      importCells: nodeFiles(nodeB).map(([p, b]) => [p, b64(b)]),
      exportCells: true,
    });
    expect(bodies(second)).toEqual([{ facet: 4, parent: 4 }]);
    expect((second.exported ?? []).map(([p]) => p)).toEqual(tree);

    // The pool's earlier flat names move into the layout on first open.
    const id = /([0-9a-f]{64})\.sqlite$/.exec(tree[2])?.[1];
    const flat = exported
      .filter(([p]) => p.endsWith(`${id}.sqlite`) || p.endsWith(`${id}.1.sqlite`))
      .map(([p, b]): [string, string] => [
        p.endsWith(".1.sqlite") ? `Parent_${id}_facets_child.sqlite` : `Parent_${id}.sqlite`,
        b64(b),
      ]);
    const moved = await run({
      url,
      format: "workerd",
      data: `layout-c-${tag}`,
      runs: [["/"], ["/"]],
      importCells: flat,
      exportCells: true,
    });
    expect(bodies(moved)).toEqual([
      { facet: 3, parent: 3 },
      { facet: 4, parent: 4 },
    ]);
    expect((moved.exported ?? []).map(([p]) => p)).toEqual(tree);
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(nodeA, { recursive: true, force: true });
    rmSync(nodeB, { recursive: true, force: true });
  }
});

// statewalker/cellb.dev#274: Cron Triggers in workerd's format keep their schedule as workerd
// serve does, in workerd's cron service's `Schedule` object (`cron/Schedule/` of the pool, its
// alarm in the namespace's metadata.sqlite); the earlier `__cellb_cron.sqlite` moves into it on
// first open and goes.
test("workerd's layout: a cron schedule in cron/Schedule/, the earlier cron state moved in", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const CRON = join(PKG, "conformance/celld-examples/cron");
  const project = `cron-${Date.now().toString(36)}`;
  const out = join(PUBLIC, project);
  const dir = mkdtempSync(join(tmpdir(), "cellb-cron-state-"));
  try {
    await buildProject(CRON, out);
    const url = `/built/${project}/`;
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((f) =>
        statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)],
      );
    for (const file of walk(out)) {
      const at = `${url}${relative(out, file).split("\\").join("/")}`;
      await expect
        .poll(async () => (await (await page.request.get(at)).body()).length, { timeout: 15_000 })
        .toBe(statSync(file).size);
    }
    // CellB's earlier cron state: the last run an hour ago.
    const legacy = join(dir, "cron.sqlite");
    const db = new DatabaseSync(legacy);
    db.exec(
      "CREATE TABLE cron_state (expression TEXT PRIMARY KEY, scheduled_time INTEGER); " +
        `INSERT INTO cron_state VALUES ('* * * * *', ${Math.floor(Date.now() / 60_000) * 60_000 - 3_600_000})`,
    );
    db.close();
    await page.goto("/load-project/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const r = (await page.evaluate((a) => (window as any).__loadProject(a), {
      url,
      format: "workerd",
      data: `cron-${Date.now().toString(36)}`,
      runs: [["/"], ["/"]],
      importCells: [["__cellb_cron.sqlite", Buffer.from(readFileSync(legacy)).toString("base64")]],
      exportCells: true,
    })) as Result;
    expect(r.ok, r.error).toBe(true);
    const names = (r.exported ?? []).map(([p]) => p);
    expect(names).toEqual([
      expect.stringMatching(/^cron\/Schedule\/[0-9a-f]{64}\.sqlite$/),
      "cron/Schedule/metadata.sqlite",
    ]);
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
