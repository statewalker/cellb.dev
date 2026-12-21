import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createFragmentHost, loadProject, nodeSqliteOpener } from "../src/node.js";

// statewalker/cellb.dev#438: a facet whose class comes from a Worker Loader runs in the loaded
// Worker's isolate (a worker thread on Node and Bun). With a data directory, its SQLite is a file
// there, named as a facet of the project's own class is: `<Class>_<id>_facets_<sha>.sqlite`, by the
// parent's facet key. So it outlives the process, and a fragment's `<data>/fragments/<id>/` holds it.
const project = join(__dirname, "../conformance/projects/isolation-api");
// The facet's segment: celld's 32 hex digits, or in workerd's format (CELLB_STORAGE_FORMAT) its
// escaped name.
// In workerd's format it is where workerd serve keeps a facet: `<uniqueKey>/<id>.<n>.sqlite`.
const facetFile = /^(Holder_[0-9a-f]{64}_facets_\w+|[\w-]+-Holder\/[0-9a-f]{64}\.\d+)\.sqlite$/;
const listed = (dir: string) => readdirSync(dir, { recursive: true, encoding: "utf8" });
const probe = async (fetch: (r: Request) => Promise<Response>) => {
  const { a, b } = await (await fetch(new Request("http://x/facet"))).json();
  return [a.n, b.n];
};
const tempData = () => mkdtempSync(join(tmpdir(), "loaded-facet-"));

describe("P11m facets of loaded code keep their data in the data directory (#438)", () => {
  it("loadProject: a restart on the same data reads the facet back", async () => {
    const data = tempData();
    const first = await loadProject(project, { data });
    expect(await probe(first.fetch)).toEqual([1, 2]);
    await first.close();
    expect(listed(data).filter((f) => facetFile.test(f))).toHaveLength(1);
    const second = await loadProject(project, { data });
    expect(await probe(second.fetch)).toEqual([3, 4]);
    await second.close();
  }, 60_000);

  it("the fragment host: under <data>/fragments/<id>/, kept by a restart, deleted with the fragment", async () => {
    const data = tempData();
    const folder = join(data, "fragments", "loaded");
    const a = createFragmentHost({ data });
    expect(await probe((await a.add("loaded", project)).runtime.fetch)).toEqual([1, 2]);
    await a.close();
    expect(listed(folder).filter((f) => facetFile.test(f))).toHaveLength(1);
    const b = createFragmentHost({ data });
    expect(await probe((await b.add("loaded", project)).runtime.fetch)).toEqual([3, 4]);
    await b.remove("loaded", { withData: true });
    expect(existsSync(folder)).toBe(false);
    await b.close();
  }, 60_000);

  it("the isolate's own databases stay out of the data directory: no row in the host's alarm index", async () => {
    const data = tempData();
    const loaded = await loadProject(join(__dirname, "fixtures/loaded-facet-alarm"), { data });
    expect(await (await loaded.fetch(new Request("http://x/"))).json()).toBe(true);
    await loaded.close();
    // The index is made with its first row (statewalker/cellb.dev#274): none, no file.
    const index = join(data, "__cellb_alarms.sqlite");
    const db = existsSync(index) ? new DatabaseSync(index, { readOnly: true }) : undefined;
    const rows = db?.prepare("SELECT class_name FROM alarms").all() ?? [];
    db?.close();
    expect(rows.map((r) => r.class_name)).not.toContain("Ticker");
    expect(readdirSync(data).filter((f) => f.startsWith("Ticker_"))).toEqual([]);
  }, 60_000);

  // Bun runs the sources as they are: each run is a process of its own, so two are a restart.
  const bun = (() => {
    try {
      return execFileSync("bun", ["--version"], { encoding: "utf8" }) && "bun";
    } catch {
      return undefined;
    }
  })();
  it.skipIf(!bun)(
    "Bun: a process restart on the same data reads the facet back",
    () => {
      const data = tempData();
      const run = () => {
        const out = execFileSync(
          "bun",
          [join(__dirname, "loaded-facet-restart.script.ts"), project, data],
          { encoding: "utf8", timeout: 60_000 },
        );
        const { a, b } = JSON.parse(out.trim().split("\n").at(-1) ?? "{}");
        return [a.n, b.n];
      };
      expect(run()).toEqual([1, 2]);
      expect(run()).toEqual([3, 4]);
      expect(listed(data).filter((f) => facetFile.test(f))).toHaveLength(1);
    },
    120_000,
  );
});

describe("P11m a deleted class's objects take their facets' files with them", () => {
  it("dropClass deletes <Class>_<id>_facets_… files (own and loaded facets), not another class's", () => {
    const dir = tempData();
    const id = "a".repeat(64);
    const facet = "b".repeat(32);
    const files = [
      `Gone_${id}.sqlite`,
      `Gone_${id}.sqlite-wal`,
      `Gone_${id}_facets_${facet}.sqlite`,
      `Gone_${id}_facets_${facet}.sqlite-wal`,
      `Gone_${id}_facets_${facet}_facets_box_2D1.sqlite`,
      `Keep_${id}_facets_${facet}.sqlite`,
      `GoneToo_${id}_facets_${facet}.sqlite`,
    ];
    for (const f of files) writeFileSync(join(dir, f), "");
    nodeSqliteOpener(dir).dropClass?.("Gone");
    expect(readdirSync(dir).sort()).toEqual(
      [`GoneToo_${id}_facets_${facet}.sqlite`, `Keep_${id}_facets_${facet}.sqlite`].sort(),
    );
  });
});

describe("P11m facets of loaded code in workerd's format", () => {
  const workerdFacet = /^[\w-]+-Holder\/[0-9a-f]{64}\.\d+\.sqlite$/;
  const tablesOf = (path: string) => {
    const db = new DatabaseSync(path, { readOnly: true });
    const rows = db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE name LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name",
      )
      .all()
      .map((r) => String(r.sql));
    db.close();
    return rows;
  };
  it("keep workerd's tables; one an earlier CellB wrote in celld's tables is converted on open", async () => {
    const data = tempData();
    const first = await loadProject(project, { data, format: "workerd" });
    expect(await probe(first.fetch)).toEqual([1, 2]);
    await first.close();
    const [file] = listed(data).filter((f) => workerdFacet.test(f));
    expect(file).toBeDefined();
    const path = join(data, file);
    expect(tablesOf(path).some((t) => t.includes("scope"))).toBe(false);
    // As CellB 0.29 left it: the isolate kept the facet in celld's tables, under a scope.
    const db = new DatabaseSync(path);
    const rows = db.prepare("SELECT key, value FROM _cf_KV").all();
    db.exec("DROP TABLE _cf_KV");
    db.exec("CREATE TABLE _cf_KV (scope TEXT, k TEXT, v TEXT, PRIMARY KEY(scope,k))");
    db.exec(
      "CREATE TABLE _cf_ALARM (scope TEXT PRIMARY KEY, at_ms INTEGER, retry INTEGER DEFAULT 0, counted_retry INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0)",
    );
    db.exec("CREATE TABLE _cf_METADATA (scope TEXT PRIMARY KEY, actor_name TEXT)");
    for (const r of rows)
      db.prepare("INSERT INTO _cf_KV VALUES ('Holder:old', ?, ?)").run(
        r.key as string,
        r.value as Uint8Array,
      );
    db.close();
    const second = await loadProject(project, { data, format: "workerd" });
    expect(await probe(second.fetch)).toEqual([3, 4]);
    await second.close();
    expect(tablesOf(path).join("\n")).not.toMatch(/scope/);
  }, 60_000);
});
