import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import {
  createProjectRuntime,
  DurableObject,
  type OpenCellSql,
  type ProjectHost,
  type WranglerConfig,
} from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";

// statewalker/cellb.dev#182: Durable Object class migrations as on Cloudflare. A rename keeps every
// object of the class, with its storage, under the new name, and names keep reaching the same ids;
// a delete removes the class's objects and their storage. Each tag is applied once per project and
// recorded with the project's data, so a restart or a reload does not apply it again.

/** One class body under several names: the same code, exported as each version calls it. */
class Notes extends DurableObject {
  async put(key: string, value: string) {
    await this.ctx.storage.put(key, value);
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS t (v TEXT)");
    this.ctx.storage.sql.exec("INSERT INTO t VALUES (?)", value);
  }
  async read(key: string) {
    const rows = this.ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 't'");
    const sql = rows.toArray().length
      ? this.ctx.storage.sql
          .exec("SELECT v FROM t")
          .toArray()
          .map((r) => r.v)
      : [];
    return { kv: (await this.ctx.storage.get(key)) ?? null, sql, id: this.ctx.id.toString() };
  }
}
const named = (name: string) => ({ [name]: class extends Notes {} })[name];
const moduleWith = (...classes: string[]) => ({
  ...Object.fromEntries(classes.map((c) => [c, named(c)])),
  default: { fetch: () => new Response("ok") },
});

type Migration = NonNullable<WranglerConfig["migrations"]>[number];
const config = (
  bindings: Record<string, string>,
  migrations: Migration[],
  extra: Partial<WranglerConfig> = {},
): WranglerConfig => ({
  name: "notes",
  durable_objects: {
    bindings: Object.entries(bindings).map(([name, class_name]) => ({ name, class_name })),
  },
  migrations,
  ...extra,
});

interface Stub {
  put(key: string, value: string): Promise<void>;
  read(key: string): Promise<{ kv: string | null; sql: string[]; id: string }>;
}
interface Namespace {
  idFromName(name: string): { toString(): string };
  getByName(name: string): Stub;
}

/** Starts the project on `host`, runs `fn` with its env, and closes it. */
async function withProject<T>(
  host: ProjectHost,
  cfg: WranglerConfig,
  classes: string[],
  fn: (env: Record<string, Namespace>, unsupported: string[]) => Promise<T>,
): Promise<T> {
  // CellB's migration rules (celld's); in workerd's format they are workerd serve's (p08j).
  const project = createProjectRuntime(cfg, moduleWith(...classes) as never, {
    format: "celld",
    ...host,
  });
  try {
    return await fn(project.runtime.env as Record<string, Namespace>, project.unsupported);
  } finally {
    await project.runtime.close();
  }
}

const dataDir = () => mkdtempSync(join(tmpdir(), "cellb-migrations-"));
const nodeHost = (dir: string, openSql: OpenCellSql = nodeSqliteOpener(dir)): ProjectHost =>
  ({ openSql, files: new MemFilesApi() }) as ProjectHost;

const V1: Migration = { tag: "v1", new_sqlite_classes: ["Old"] };
const V2: Migration = { tag: "v2", renamed_classes: [{ from: "Old", to: "New" }] };

describe("Durable Object class migrations (statewalker/cellb.dev#182)", () => {
  it("renamed_classes keeps every object and its storage under the new name, with the same ids", async () => {
    const dir = dataDir();
    const before = await withProject(
      nodeHost(dir),
      config({ N: "Old" }, [V1]),
      ["Old"],
      async (env) => {
        await env.N.getByName("a").put("k", "a1");
        await env.N.getByName("b").put("k", "b1");
        return env.N.idFromName("a").toString();
      },
    );
    await withProject(
      nodeHost(dir),
      config({ N: "New" }, [V1, V2]),
      ["New"],
      async (env, unsupported) => {
        expect(unsupported).toEqual([]);
        expect(env.N.idFromName("a").toString()).toBe(before);
        expect(await env.N.getByName("a").read("k")).toEqual({ kv: "a1", sql: ["a1"], id: before });
        expect((await env.N.getByName("b").read("k")).kv).toBe("b1");
      },
    );
  });

  it("records the applied tags with the data: a restart keeps the rename even once the config drops it", async () => {
    const dir = dataDir();
    await withProject(nodeHost(dir), config({ N: "Old" }, [V1]), ["Old"], (env) =>
      env.N.getByName("a").put("k", "a1"),
    );
    await withProject(nodeHost(dir), config({ N: "New" }, [V1, V2]), ["New"], async () => {});
    // As on Cloudflare, migrations already applied may leave the config.
    await withProject(
      nodeHost(dir),
      config({ N: "New" }, []),
      ["New"],
      async (env, unsupported) => {
        expect(unsupported).toEqual([]);
        expect((await env.N.getByName("a").read("k")).kv).toBe("a1");
      },
    );
  });

  it("a fresh project applies every tag: the renamed class is reached by the ids an upgraded one has", async () => {
    const upgraded = dataDir();
    await withProject(nodeHost(upgraded), config({ N: "Old" }, [V1]), ["Old"], async () => {});
    const idUpgraded = await withProject(
      nodeHost(upgraded),
      config({ N: "New" }, [V1, V2]),
      ["New"],
      async (env) => env.N.idFromName("a").toString(),
    );
    const idFresh = await withProject(
      nodeHost(dataDir()),
      config({ N: "New" }, [V1, V2]),
      ["New"],
      async (env) => env.N.idFromName("a").toString(),
    );
    expect(idFresh).toBe(idUpgraded);
  });

  it("works in memory too (the browser's stores reach cells by the same keys)", async () => {
    const openSql = nodeSqliteOpener();
    const host = nodeHost("", openSql);
    await withProject(host, config({ N: "New" }, [V1, V2]), ["New"], async (env, unsupported) => {
      expect(unsupported).toEqual([]);
      await env.N.getByName("a").put("k", "a1");
      expect((await env.N.getByName("a").read("k")).kv).toBe("a1");
    });
  });

  it("a class created later under the renamed class's old name starts empty", async () => {
    const dir = dataDir();
    await withProject(nodeHost(dir), config({ N: "Old" }, [V1]), ["Old"], (env) =>
      env.N.getByName("a").put("k", "a1"),
    );
    const V3: Migration = { tag: "v3", new_sqlite_classes: ["Old"] };
    await withProject(
      nodeHost(dir),
      config({ N: "New", O: "Old" }, [V1, V2, V3]),
      ["New", "Old"],
      async (env, unsupported) => {
        expect(unsupported).toEqual([]);
        expect((await env.N.getByName("a").read("k")).kv).toBe("a1");
        expect(await env.O.getByName("a").read("k")).toMatchObject({ kv: null, sql: [] });
        expect(env.O.idFromName("a").toString()).not.toBe(env.N.idFromName("a").toString());
      },
    );
  });

  it("a chain of renames keeps the data of the first class", async () => {
    const dir = dataDir();
    await withProject(nodeHost(dir), config({ N: "Old" }, [V1]), ["Old"], (env) =>
      env.N.getByName("a").put("k", "a1"),
    );
    const V3: Migration = { tag: "v3", renamed_classes: [{ from: "New", to: "Newest" }] };
    await withProject(
      nodeHost(dir),
      config({ N: "Newest" }, [V1, V2, V3]),
      ["Newest"],
      async (env, unsupported) => {
        expect(unsupported).toEqual([]);
        expect((await env.N.getByName("a").read("k")).kv).toBe("a1");
      },
    );
  });

  it("deleted_classes deletes the class's objects and their files, once: a class re-created later keeps its data", async () => {
    const dir = dataDir();
    const V0: Migration = { tag: "v1", new_sqlite_classes: ["Keep", "Gone"] };
    await withProject(
      nodeHost(dir),
      config({ K: "Keep", G: "Gone" }, [V0]),
      ["Keep", "Gone"],
      async (env) => {
        await env.K.getByName("a").put("k", "keep");
        await env.G.getByName("a").put("k", "gone");
      },
    );
    expect(readdirSync(dir).some((f) => f.startsWith("Gone_"))).toBe(true);
    const D: Migration = { tag: "v2", deleted_classes: ["Gone"] };
    await withProject(
      nodeHost(dir),
      config({ K: "Keep" }, [V0, D]),
      ["Keep"],
      async (env, unsupported) => {
        expect(unsupported).toEqual([]);
        expect((await env.K.getByName("a").read("k")).kv).toBe("keep");
      },
    );
    expect(readdirSync(dir).filter((f) => f.startsWith("Gone_"))).toEqual([]);
    // Re-created: empty, and what it stores survives restarts (the delete does not run again).
    const R: Migration = { tag: "v3", new_sqlite_classes: ["Gone"] };
    const cfg = config({ K: "Keep", G: "Gone" }, [V0, D, R]);
    await withProject(nodeHost(dir), cfg, ["Keep", "Gone"], async (env) => {
      expect((await env.G.getByName("a").read("k")).kv).toBe(null);
      await env.G.getByName("a").put("k", "again");
    });
    await withProject(nodeHost(dir), cfg, ["Keep", "Gone"], async (env) => {
      expect((await env.G.getByName("a").read("k")).kv).toBe("again");
      expect((await env.K.getByName("a").read("k")).kv).toBe("keep");
    });
  });

  it("refuses a binding to a deleted class", async () => {
    const D: Migration = { tag: "v2", deleted_classes: ["Old"] };
    await withProject(
      nodeHost(dataDir()),
      config({ N: "Old" }, [V1, D]),
      ["Old"],
      async (env, unsupported) => {
        expect(env.N).toBeUndefined();
        expect(unsupported).toEqual([
          'durable_objects.bindings[N]: class "Old" was deleted by migration "v2"',
        ]);
      },
    );
  });

  it("refuses a migration that does not apply, and every tag after it, recording none of them", async () => {
    const dir = dataDir();
    const bad: Migration = { tag: "v2", renamed_classes: [{ from: "Missing", to: "New" }] };
    const V3: Migration = { tag: "v3", new_sqlite_classes: ["Other"] };
    await withProject(
      nodeHost(dir),
      config({ N: "Old" }, [V1, bad, V3]),
      ["Old", "Other"],
      async (_env, unsupported) => {
        expect(unsupported).toEqual([
          'migrations[v2]: renamed_classes: no class "Missing" to rename (not applied, nor the tags after it)',
        ]);
      },
    );
    // Fixed, it applies on the next start.
    await withProject(
      nodeHost(dir),
      config({ N: "New" }, [V1, V2]),
      ["New"],
      async (_env, unsupported) => {
        expect(unsupported).toEqual([]);
      },
    );
  });

  it("a store that cannot delete files reports it, and the next start deletes them", async () => {
    const dir = dataDir();
    const V0: Migration = { tag: "v1", new_sqlite_classes: ["Gone"] };
    await withProject(nodeHost(dir), config({ G: "Gone" }, [V0]), ["Gone"], (env) =>
      env.G.getByName("a").put("k", "gone"),
    );
    const D: Migration = { tag: "v2", deleted_classes: ["Gone"] };
    const failing = Object.assign(nodeSqliteOpener(dir), {
      dropClass() {
        throw new Error("disk busy");
      },
    }) as OpenCellSql;
    await withProject(
      nodeHost(dir, failing),
      config({}, [V0, D]),
      [],
      async (_env, unsupported) => {
        expect(unsupported).toEqual([
          'migrations: the storage of deleted class "Gone" is not deleted yet (disk busy); the next start tries again',
        ]);
      },
    );
    expect(readdirSync(dir).some((f) => f.startsWith("Gone_"))).toBe(true);
    await withProject(nodeHost(dir), config({}, [V0, D]), [], async (_env, unsupported) => {
      expect(unsupported).toEqual([]);
    });
    expect(readdirSync(dir).filter((f) => f.startsWith("Gone_"))).toEqual([]);
  });

  it("a store that cannot delete a class's cells at all says so", async () => {
    const plain = nodeSqliteOpener();
    const noDrop = ((key: string) => plain(key)) as OpenCellSql;
    const D: Migration = { tag: "v2", deleted_classes: ["Old"] };
    await withProject(nodeHost("", noDrop), config({}, [V1, D]), [], async (_env, unsupported) => {
      expect(unsupported).toEqual([
        "migrations: the storage of deleted class \"Old\" is not deleted (this host's store cannot delete a class's cells); its objects are no longer reachable",
      ]);
    });
  });

  it("on a bucket host, whose record is not kept across starts, says that applied tags must stay in the config", async () => {
    const { applyClassMigrations } = await import("../src/project/class-migrations.js");
    const state = applyClassMigrations(nodeSqliteOpener(), [V1, V2], { bucket: true });
    expect(state.storageOf("New")).toBe("Old");
    expect(state.unsupported).toEqual([
      "migrations: this host keeps no record of the tags applied across starts (its cells are in a bucket): keep every renamed_classes and deleted_classes migration in the config",
    ]);
    expect(applyClassMigrations(nodeSqliteOpener(), [V1], { bucket: true }).unsupported).toEqual(
      [],
    );
  });

  // statewalker/cellb.dev#468: on OPFS each commit costs a journal's writes and syncs, and the
  // record's schema in commits of its own cost a fresh project in a tab ~30 ms of its start.
  it("writes the record, its schema included, in one transaction", async () => {
    const { applyClassMigrations, MIGRATIONS_DB } = await import(
      "../src/project/class-migrations.js"
    );
    const inner = nodeSqliteOpener();
    const statements: string[] = [];
    const recording = Object.assign((key: string) => {
      const db = inner(key);
      if (key !== MIGRATIONS_DB) return db;
      const exec = db.exec.bind(db);
      db.exec = ((sql: string, params?: unknown[]) => {
        statements.push(sql.trim().split(/\s+/).slice(0, 2).join(" ").toUpperCase());
        return exec(sql, params as never);
      }) as typeof db.exec;
      return db;
    }, inner) as OpenCellSql;
    applyClassMigrations(recording, [V1, V2]);
    expect(statements[0]).toBe("BEGIN IMMEDIATE");
    expect(statements.at(-1)).toBe("COMMIT");
    expect(statements.filter((s) => s === "BEGIN IMMEDIATE" || s === "COMMIT")).toHaveLength(2);
    expect(statements.filter((s) => s === "CREATE TABLE")).toHaveLength(4);
  });
});
