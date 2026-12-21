import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import { buildProject } from "../src/project/build.ts";

// An OPFS pool whose project names no storage format keeps the one its data is in
// (statewalker/cellb.dev#274): a new pool is workerd's; a pool of CellB 0.29's default format,
// celld's, stays celld's with a deprecation warning (its conversion is to come,
// statewalker/cellb.dev#326); a pool of workerd's stays workerd's. The 0.29 data is
// test/fixtures/cellb-0.29's, the `*.sqlite` files of its Node data directories, imported.
const PKG = resolve(import.meta.dirname, "..");
const FIXTURES = join(PKG, "test/fixtures/cellb-0.29");
const PUBLIC = join(PKG, "e2e-browser/pages/public/built");

type Job = {
  url: string;
  data: string;
  runs: string[][];
  importCells?: [string, string][];
  exportCells?: boolean;
  format?: "celld" | "workerd";
};
type Result = {
  ok: boolean;
  error?: string;
  out: { status: number; body: string }[][];
  exported?: [string, string][];
  log: string[];
};

/** What CellB 0.29 wrote in `format`: the unique id `/write` made, and its cells to import. */
function cellsOf029(format: "celld" | "workerd") {
  const f = JSON.parse(readFileSync(join(FIXTURES, `data-${format}.json`), "utf8")) as {
    written: { unique: string };
    files: Record<string, string>;
  };
  const cells = Object.entries(f.files)
    .filter(([path]) => path.endsWith(".sqlite"))
    .map(([path, gz]): [string, string] => [
      path,
      gunzipSync(Buffer.from(gz, "base64")).toString("base64"),
    ]);
  return { unique: f.written.unique, cells };
}

test("an OPFS pool keeps the storage format of the data it holds; a new pool is workerd's", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const project = `fmt-${Date.now().toString(36)}`;
  const out = join(PUBLIC, project);
  try {
    await buildProject(join(FIXTURES, "project"), out);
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
    // biome-ignore lint/suspicious/noExplicitAny: the page's job runner
    const load = (job: Job) => page.evaluate((a) => (window as any).__loadProject(a), job);
    const run = async (job: Omit<Job, "url">) => {
      const r = (await load({ url, ...job })) as Result;
      expect(r.ok, r.error).toBe(true);
      return r;
    };
    const answers = (r: Result) =>
      r.out.flat().map((x) => (x.status === 200 ? JSON.parse(x.body) : x));
    const deprecated = (r: Result) => r.log.filter((m) => /deprecated/.test(m));
    const names = (r: Result) => (r.exported ?? []).map(([n]) => n);
    const tag = Date.now().toString(36);

    // A new pool: workerd's layout (no flat file), no warning; so again on the next load.
    const fresh = await run({ data: `fmt-new-${tag}`, runs: [["/write"]], exportCells: true });
    expect(deprecated(fresh)).toEqual([]);
    expect(names(fresh)).toContainEqual(
      expect.stringMatching(/^fmt-SqlOnly\/[0-9a-f]{64}\.sqlite$/),
    );
    expect(names(fresh).filter((n) => !n.includes("/"))).toEqual([]);
    const { unique } = answers(fresh)[0];
    const again = await run({ data: `fmt-new-${tag}`, runs: [[`/read?unique=${unique}`]] });
    expect(answers(again)).toEqual([
      { counter: 2, sql: 2, unique: 2, d1: 1, kv: "v", r2: "hello" },
    ]);
    expect(deprecated(again)).toEqual([]);

    // CellB 0.29's default format, celld's: kept (flat files), its data read, warned at each load.
    const celld = cellsOf029("celld");
    const pool = `fmt-celld-${tag}`;
    const kept = await run({
      data: pool,
      importCells: celld.cells,
      runs: [[`/read?unique=${celld.unique}`], [`/read?unique=${celld.unique}`]],
      exportCells: true,
    });
    // R2's objects are no cell: not imported.
    expect(answers(kept)).toEqual([
      { counter: 2, sql: 2, unique: 2, d1: 1, kv: "v", r2: null },
      { counter: 3, sql: 3, unique: 3, d1: 1, kv: "v", r2: null },
    ]);
    expect(deprecated(kept)).toHaveLength(2);
    expect(deprecated(kept)[0]).toContain(`OPFS pool "${pool}"`);
    expect(deprecated(kept)[0]).toContain('format: "celld"');
    // No namespace directory: only KV's and the queues' (workerd's services, in both formats).
    expect(names(kept).filter((n) => n.includes("/") && !/^(?:kv|queues)\//.test(n))).toEqual([]);
    // Named, it is kept so without the warning.
    const named = await run({
      data: pool,
      format: "celld",
      runs: [[`/read?unique=${celld.unique}`]],
    });
    expect(answers(named)).toMatchObject([{ counter: 4, unique: 4 }]);
    expect(deprecated(named)).toEqual([]);

    // CellB 0.29's workerd format: kept, laid out as workerd serve's data directory, no warning.
    const workerd = cellsOf029("workerd");
    const moved = await run({
      data: `fmt-workerd-${tag}`,
      importCells: workerd.cells,
      runs: [[`/read?unique=${workerd.unique}`]],
      exportCells: true,
    });
    expect(answers(moved)).toEqual([{ counter: 2, sql: 2, unique: 2, d1: 1, kv: "v", r2: null }]);
    expect(deprecated(moved)).toEqual([]);
    expect(names(moved)).toContainEqual(
      expect.stringMatching(/^fmt-Counter\/[0-9a-f]{64}\.sqlite$/),
    );
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
