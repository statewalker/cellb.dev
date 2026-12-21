import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { idFromName } from "../src/core/id.js";
import { loadProject } from "../src/node.js";

// A D1 database with no `database_id` (statewalker/cellb.dev#516): workerd serve names its object
// by the binding alone (cli/project.rs: `id.as_ref().unwrap_or(binding)`), where CellB took the
// `database_name` first. In workerd's format CellB names it as workerd serve does, and finds the
// database it kept under the old name. D1's objects are kept where workerd serve keeps them,
// `<data>/d1/D1Database/<id>.sqlite`; the files CellB 0.x kept as
// `<data>/__D1Database_workerd_<id>.sqlite` move there (statewalker/cellb.dev#274).

const temps: string[] = [];
const temp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
};
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

const WORKER = `export default {
  async fetch(request, env) {
    const { sql, params = [] } = await request.json();
    const { results } = await env.DB.prepare(sql).bind(...params).run();
    return Response.json(results);
  },
};
`;
function project(d1: Record<string, string>): string {
  const dir = temp("p516-project-");
  const config = {
    name: "p516",
    main: "index.js",
    compatibility_date: "2026-01-01",
    d1_databases: [{ binding: "DB", ...d1 }],
  };
  writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify(config));
  writeFileSync(join(dir, "index.js"), WORKER);
  return dir;
}
async function ask(dir: string, data: string, ...bodies: unknown[]) {
  const p = await loadProject(dir, { data, format: "workerd" });
  try {
    const out = [];
    for (const b of bodies)
      out.push(
        await (
          await p.fetch(new Request("http://x/", { method: "POST", body: JSON.stringify(b) }))
        ).json(),
      );
    return out;
  } finally {
    await p.close();
  }
}
const d1Files = (data: string) =>
  existsSync(join(data, "d1", "D1Database"))
    ? readdirSync(join(data, "d1", "D1Database")).sort()
    : [];
const idOf = (name: string) => idFromName("D1Database", name).toString();

const CREATE = { sql: "CREATE TABLE t (v TEXT)" };
const INSERT = { sql: "INSERT INTO t VALUES (?)", params: ["kept"] };
const SELECT = { sql: "SELECT v FROM t" };

describe("P516 a D1 database without database_id, in workerd's format", () => {
  it("is the object workerd serve names by the binding", async () => {
    const data = temp("p516-");
    await ask(project({ database_name: "named" }), data, CREATE, INSERT);
    expect(d1Files(data)).toEqual([`${idOf("DB")}.sqlite`, "metadata.sqlite"]);
  });

  it("finds the database CellB kept under its database_name", async () => {
    const data = temp("p516-old-");
    // What CellB did before: the database_name as the database's id.
    await ask(project({ database_name: "named", database_id: "named" }), data, CREATE, INSERT);
    expect(await ask(project({ database_name: "named" }), data, SELECT)).toEqual([[{ v: "kept" }]]);
    // Moved once: written to now, the old one is not read again.
    await ask(project({ database_name: "named" }), data, { sql: "DELETE FROM t" });
    expect(await ask(project({ database_name: "named" }), data, SELECT)).toEqual([[]]);
  });

  it("D1's files of CellB 0.x move to workerd serve's place", async () => {
    const data = temp("p516-flat-");
    await ask(project({ database_id: "db-1" }), data, CREATE, INSERT);
    const id = idOf("db-1");
    // As CellB 0.x left them: flat, under the storage name `__D1Database_workerd`.
    renameSync(
      join(data, "d1", "D1Database", `${id}.sqlite`),
      join(data, `__D1Database_workerd_${id}.sqlite`),
    );
    rmSync(join(data, "d1"), { recursive: true });
    mkdirSync(join(data, "files"), { recursive: true });
    expect(await ask(project({ database_id: "db-1" }), data, SELECT)).toEqual([[{ v: "kept" }]]);
    expect(d1Files(data)).toEqual([`${id}.sqlite`, "metadata.sqlite"]);
    expect(readdirSync(data).some((f) => f.startsWith("__D1Database_workerd"))).toBe(false);
  });
});

describe("P516 D1 in workerd's format when no load option names the format", () => {
  it("is kept where workerd serve keeps it, as the runtime's other objects are", async () => {
    const data = temp("p516-env-");
    const before = process.env.CELLB_STORAGE_FORMAT;
    process.env.CELLB_STORAGE_FORMAT = "workerd";
    try {
      const p = await loadProject(project({ database_name: "named" }), { data });
      try {
        for (const b of [CREATE, INSERT])
          await p.fetch(new Request("http://x/", { method: "POST", body: JSON.stringify(b) }));
      } finally {
        await p.close();
      }
    } finally {
      if (before === undefined) delete process.env.CELLB_STORAGE_FORMAT;
      else process.env.CELLB_STORAGE_FORMAT = before;
    }
    expect(d1Files(data)).toEqual([`${idOf("DB")}.sqlite`, "metadata.sqlite"]);
  });
});
