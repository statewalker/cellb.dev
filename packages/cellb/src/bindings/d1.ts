/**
 * D1 as `workerd serve` runs it (cli/project.rs `d1_services`): workerd's binding client
 * (`cloudflare-internal:d1-api`, vendored unchanged as `makeD1Binding`) over workerd's own D1
 * Worker (`/workerd/d1.js`, vendored unchanged from the release cellb records its conformance
 * with: vendor/workerd-d1, scripts/vendor-workerd-d1.mjs):
 *
 * - each database is one object of the engine's class `D1Database`, in the namespace whose
 *   `uniqueKey` is `D1Database` (workerd's bundled Worker takes its class's name), named by the
 *   database's id (`preview_database_id`, else `database_id`, else the binding's name): so in
 *   workerd's storage format its id, and its place in a bucket, are workerd serve's;
 * - a binding is the d1-api client over the engine's default entrypoint, with props
 *   `{ database: <id> }` and env `{ DATABASE: <that namespace> }`.
 *
 * The tables are the object's own SQLite database, as under Miniflare's simulator (which celld
 * and earlier CellB ran). The one thing added around the engine is what workerd's SQLite gives
 * it and CellB's `ctx.storage.sql` words otherwise: the authorizer's refusals (BEGIN, SAVEPOINT,
 * ATTACH, TEMP objects) and errors worded as workerd's (`<message>: SQLITE_<code>`).
 */
// @ts-expect-error — vendored JS (scripts/vendor-workerd-d1.mjs)
import { d1Engine } from "../../vendor/workerd-d1/d1.js";
import { DurableObject, WorkerEntrypoint } from "../core/durable-object.js";
import { entrypointStub } from "../core/handles.js";
import { splitSqlStatements } from "../core/sql-split.js";
import type { DurableObjectState } from "../core/state.js";
import { makeD1Binding } from "../miniflare-compat/vendored.js";

export { makeD1Binding };

const engine = d1Engine({ DurableObject, WorkerEntrypoint }) as {
  D1Database: new (ctx: DurableObjectState, env: unknown) => object;
  default: D1EntrypointClass;
};

/** The shape of workerd's D1 Worker entrypoint class (a `WorkerEntrypoint` subclass). */
export type D1EntrypointClass = new (ctx: unknown, env: unknown) => object;

/** The class name workerd's D1 namespace has, and so its `uniqueKey`. */
export const D1_UNIQUE_KEY = "D1Database";

/** workerd's D1 Worker's default entrypoint (props `{ database }`, env `{ DATABASE }`). */
export const D1Entrypoint: D1EntrypointClass = engine.default;

/**
 * The `Fetcher` d1-api.ts gets in workerd serve: the D1 Worker's entrypoint with props
 * `{ database }` and env `{ DATABASE: <the D1Database namespace> }`.
 */
export function d1Fetcher(objects: unknown, database: string) {
  return entrypointStub(D1Entrypoint, { DATABASE: objects }, { database }) as {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  };
}

/**
 * In the D1 object's env: the namespace of the objects CellB kept databases in before it ran
 * workerd's D1 Worker in workerd's storage format (`cells:v1:d1:__D1Database`, celld's key), so a
 * database stored there is moved in on its first open here (see `moveIn`).
 */
export const D1_LEGACY = "D1_LEGACY";

/**
 * In the D1 object's env: the names CellB gave databases without an id before
 * (statewalker/cellb.dev#516: their `database_name`), by the name workerd serve gives them (the
 * binding's). Such a database, kept in the object of its former name, moves in on first open.
 */
export const D1_FORMER_NAMES = "D1_FORMER_NAMES";
/** In the D1 object's env, with `D1_LEGACY`: the names `D1_LEGACY` holds databases of (all if absent). */
export const D1_LEGACY_NAMES = "D1_LEGACY_NAMES";
/**
 * In the D1 object's env, on a bucket: `(legacy, name)`, whether the bucket holds the object of
 * `name` in `D1_LEGACY` (`legacy`) or in this namespace (a former name), found from the bucket's
 * listing, which opens nothing: an object opened only to look would be created.
 */
export const D1_HELD = "D1_HELD";
type Held = (legacy: boolean, name: string) => Promise<boolean>;

/** workerd's D1 object (d1.js `D1Database`) over a `ctx.storage.sql` that answers as workerd's. */
export class D1DatabaseObject extends engine.D1Database {
  readonly #ctx: DurableObjectState;
  constructor(ctx: DurableObjectState, env: Record<string, unknown> | undefined) {
    super(asWorkerdSql(ctx), env);
    this.#ctx = ctx;
    const name = ctx.id.name;
    const legacyNames = env?.[D1_LEGACY_NAMES] as string[] | undefined;
    const former =
      name === undefined
        ? undefined
        : (env?.[D1_FORMER_NAMES] as Record<string, string> | undefined)?.[name];
    const from = former ?? name;
    const legacy =
      from !== undefined && (!legacyNames || legacyNames.includes(from))
        ? (env?.[D1_LEGACY] as LegacyNamespace | undefined)
        : undefined;
    const own = env?.DATABASE as LegacyNamespace | undefined;
    const held = env?.[D1_HELD] as Held | undefined;
    if (legacy || (former && own))
      void ctx.blockConcurrencyWhile(async () => {
        // Under its former name in this namespace first, then in the objects of before.
        if (former && own) await moveIn(ctx, own, former, held && (() => held(false, former)));
        if (legacy && from !== undefined)
          await moveIn(ctx, legacy, from, held && (() => held(true, from)));
      });
  }
  /** The database's tables, for the object of its new name (once). */
  moveOut(): D1Tables | null {
    return moveOutOf(this.#ctx.storage);
  }
  moved(): void {
    this.#ctx.storage.kv.put(MOVED, Date.now());
  }
}

/** A database's tables as `LegacyD1Object.moveOut` gives them. */
export interface D1Tables {
  /** sqlite_schema's rows of the application's objects, in creation order. */
  schema: { type: string; name: string; tbl_name: string; sql: string }[];
  /**
   * Each table's columns, as SQL names (quoted, and a bare rowid name first where its rowid is
   * kept), and rows: ordinary and virtual tables, and sqlite_sequence.
   */
  rows: Record<string, { columns: string[]; rows: unknown[][] }>;
}
type LegacyNamespace = {
  getByName(name: string): { moveOut(): Promise<D1Tables | null>; moved(): Promise<void> };
};

const MOVED = "cellb:d1-moved-to-workerd-D1Database";
const OWN = "name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'";

/** True when `sql`'s database holds a table, view, index or trigger of the application's. */
const hasOwnObjects = (sql: SqlLike) =>
  sql.exec(`SELECT 1 FROM sqlite_schema WHERE ${OWN} LIMIT 1`).toArray().length > 0;
type SqlLike = {
  exec(
    q: string,
    ...v: unknown[]
  ): { toArray(): Record<string, unknown>[]; raw(): Iterable<unknown[]>; columnNames: string[] };
};

/**
 * The objects a database lived in before CellB ran workerd's D1 Worker in workerd's storage
 * format: named by the same database id in celld's namespace (`cells:v1:d1:__D1Database`), the
 * tables in the object's database. `moveOut` gives them to the new object once; the old object
 * keeps them, marked moved, so an older CellB still reads them as they were then.
 */
export class LegacyD1Object extends DurableObject {
  moveOut(): D1Tables | null {
    return moveOutOf(this.ctx.storage);
  }

  moved(): void {
    this.ctx.storage.kv.put(MOVED, Date.now());
  }
}

/** A database's tables, unless moved already or holding none of the application's. */
function moveOutOf(storage: DurableObjectState["storage"]): D1Tables | null {
  const sql = storage.sql as unknown as SqlLike;
  if (storage.kv.get(MOVED) !== undefined || !hasOwnObjects(sql)) return null;
  const schema = sql
    .exec(
      `SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE ${OWN} AND sql IS NOT NULL ORDER BY rowid`,
    )
    .toArray() as D1Tables["schema"];
  const shadow = shadowTables(schema);
  const rows: D1Tables["rows"] = {};
  const tables = schema.filter((o) => o.type === "table" && !shadow.has(o.name)).map((o) => o.name);
  if (sql.exec("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_sequence'").toArray().length)
    tables.push("sqlite_sequence");
  for (const t of tables) {
    const info = sql.exec(`PRAGMA table_xinfo(${escapeId(t)})`).toArray() as TableColumn[];
    // Only the columns a row stores as written: generated ones (table_xinfo's hidden 2 and 3) are
    // computed again, and a virtual table's hidden ones (1: FTS5's `<table>` and `rank`) are not
    // columns to insert into.
    const names = info.filter((c) => c.hidden === 0).map((c) => escapeId(c.name));
    if (!names.length) continue;
    const created = schema.find((o) => o.type === "table" && o.name === t)?.sql ?? "";
    const rowid = keptRowid(t, created, info);
    const columns = rowid ? [rowid, ...names] : names;
    const cursor = sql.exec(`SELECT ${columns.join(", ")} FROM ${escapeId(t)}`);
    rows[t] = { rows: [...cursor.raw()], columns };
  }
  return { schema, rows };
}

type TableColumn = { name: string; type: string; pk: number; hidden: number };

/**
 * The name to copy a table's rowid by, where the rowid is not one of its columns already, so the
 * rows keep the rowids triggers, joins and `last_row_id` gave them: an ordinary table without an
 * INTEGER PRIMARY KEY (which is the rowid), and the full-text tables (FTS3/4/5), whose index rows
 * are addressed by it. `undefined` for a table without rowid, one whose rowid is its INTEGER
 * PRIMARY KEY, other virtual tables, and one whose columns hide every name of the rowid.
 */
function keptRowid(table: string, created: string, info: TableColumn[]): string | undefined {
  if (table === "sqlite_sequence") return undefined;
  if (/^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(created)) {
    if (!/\bUSING\s+fts[345]\b/i.test(created)) return undefined;
  } else {
    if (/\bWITHOUT\s+ROWID\b/i.test(created)) return undefined;
    const pk = info.filter((c) => c.pk > 0);
    if (pk.length === 1 && pk[0].type.trim().toUpperCase() === "INTEGER") return undefined;
  }
  const taken = new Set(info.map((c) => c.name.toLowerCase()));
  return ["rowid", "_rowid_", "oid"].find((n) => !taken.has(n));
}

/** The tables virtual tables keep their data in (`<vtab>_<suffix>`), which they create themselves. */
function shadowTables(schema: D1Tables["schema"]): Set<string> {
  const virtual = schema
    .filter((o) => o.type === "table" && /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(o.sql))
    .map((o) => `${o.name}_`);
  return new Set(
    schema
      .filter((o) => o.type === "table" && virtual.some((v) => o.name.startsWith(v)))
      .map((o) => o.name),
  );
}

const escapeId = (id: string) => `"${id.replace(/"/g, '""')}"`;
/** Per runtime (its legacy namespace): the databases asked already. */
const checked = new WeakMap<LegacyNamespace, Set<string>>();

/**
 * Moves a database CellB stored before in `legacy` (under `name`, by default this object's) into this object, if this one
 * holds none of the application's objects yet: tables first, their rows, then indexes, views and
 * triggers (so triggers do not fire on the copy), in one transaction; then marks the old one
 * moved. Asked once per runtime and database while this object has no tables; on a bucket only
 * once `held` found the old object there.
 */
async function moveIn(
  ctx: DurableObjectState,
  legacy: LegacyNamespace,
  name = ctx.id.name,
  held?: () => Promise<boolean>,
): Promise<void> {
  const sql = ctx.storage.sql as unknown as SqlLike;
  const asked = checked.get(legacy) ?? new Set<string>();
  checked.set(legacy, asked);
  if (name === undefined || asked.has(name) || hasOwnObjects(sql)) return;
  if (held && !(await held())) {
    asked.add(name);
    return;
  }
  const old = legacy.getByName(name);
  const tables = await old.moveOut();
  if (!tables) {
    asked.add(name);
    return;
  }
  const shadow = shadowTables(tables.schema);
  ctx.storage.transactionSync(() => {
    for (const o of tables.schema) if (o.type === "table" && !shadow.has(o.name)) sql.exec(o.sql);
    for (const [table, { columns, rows }] of Object.entries(tables.rows)) {
      if (!rows.length) continue;
      // Copying the rows of an AUTOINCREMENT table counted them: the old sequence replaces that.
      if (table === "sqlite_sequence") sql.exec("DELETE FROM sqlite_sequence");
      const insert = `INSERT INTO ${escapeId(table)} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
      for (const row of rows) sql.exec(insert, ...row);
    }
    for (const o of tables.schema) if (o.type !== "table") sql.exec(o.sql);
  });
  asked.add(name);
  await old.moved();
}

type Cursor = { raw(): Iterator<unknown[]> & Iterable<unknown[]> } & Record<string, unknown>;
type Sql = { exec(query: string, ...values: unknown[]): Cursor } & Record<string, unknown>;

/** `ctx` whose `storage.sql.exec` refuses and words failures as workerd's SQLite does. */
function asWorkerdSql(ctx: DurableObjectState): DurableObjectState {
  const storage = ctx.storage;
  let sql: Sql | undefined;
  const workerdSql = () =>
    (sql ??= new Proxy(storage.sql as unknown as Sql, {
      get(target, key) {
        if (key !== "exec") {
          const v = Reflect.get(target, key, target);
          return typeof v === "function" ? v.bind(target) : v;
        }
        return (query: string, ...values: unknown[]) => {
          refuseAsWorkerd(query);
          return worded(() => cursorAsWorkerd(target.exec(query, ...values)));
        };
      },
    }));
  const s = new Proxy(storage, {
    get(target, key) {
      if (key === "sql") return workerdSql();
      const v = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return new Proxy(ctx, {
    get(target, key) {
      if (key === "storage") return s;
      const v = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

function worded<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    throw new Error(workerdSqlMessage(e));
  }
}

/** A cursor whose rows, read as they come, fail worded as workerd's. */
function cursorAsWorkerd(cursor: Cursor): Cursor {
  return new Proxy(cursor, {
    get(target, key) {
      const v = Reflect.get(target, key, target);
      if (key !== "raw" || typeof v !== "function")
        return typeof v === "function" ? v.bind(target) : v;
      return () => {
        const it = worded(() => (v as () => Iterator<unknown[]>).call(target));
        const wrapped: Iterator<unknown[]> & Iterable<unknown[]> = {
          next: () => worded(() => it.next()),
          [Symbol.iterator]: () => wrapped,
        };
        return wrapped;
      };
    },
  });
}

/** sql.c++'s `SqlStorageRegulator::allowTransactions()`. */
export const TRANSACTION_REFUSED =
  "To execute a transaction, please use the state.storage.transaction() or " +
  "state.storage.transactionSync() APIs instead of the SQL BEGIN TRANSACTION or SAVEPOINT " +
  "statements. The JavaScript API is safer because it will automatically roll back on " +
  "exceptions, and because it interacts correctly with Durable Objects' automatic atomic " +
  "write coalescing.";

const TRANSACTION = /^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;
const UNAUTHORIZED =
  /^\s*(ATTACH|DETACH)\b|^\s*CREATE\s+(TEMP|TEMPORARY)\b|^\s*CREATE\s+(UNIQUE\s+)?INDEX\b[^(]*\btemp\s*\./i;

/** What workerd's authorizer refuses in a D1 statement, before SQLite runs any of it. */
function refuseAsWorkerd(query: string): void {
  for (const s of splitSqlStatements(query)) {
    if (TRANSACTION.test(s)) throw new Error(TRANSACTION_REFUSED);
    if (UNAUTHORIZED.test(s)) throw new Error("not authorized: SQLITE_AUTH");
  }
}

// https://www.sqlite.org/rescode.html#primary_result_code_list (util/sqlite.c++ namedErrorCode)
const PRIMARY = [
  "SQLITE_OK",
  "SQLITE_ERROR",
  "SQLITE_INTERNAL",
  "SQLITE_PERM",
  "SQLITE_ABORT",
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
  "SQLITE_NOMEM",
  "SQLITE_READONLY",
  "SQLITE_INTERRUPT",
  "SQLITE_IOERR",
  "SQLITE_CORRUPT",
  "SQLITE_NOTFOUND",
  "SQLITE_FULL",
  "SQLITE_CANTOPEN",
  "SQLITE_PROTOCOL",
  "SQLITE_EMPTY",
  "SQLITE_SCHEMA",
  "SQLITE_TOOBIG",
  "SQLITE_CONSTRAINT",
  "SQLITE_MISMATCH",
  "SQLITE_MISUSE",
  "SQLITE_NOLFS",
  "SQLITE_AUTH",
  "SQLITE_FORMAT",
  "SQLITE_RANGE",
  "SQLITE_NOTADB",
  "SQLITE_NOTICE",
  "SQLITE_WARNING",
];
// The extended codes a statement's failure gives (util/sqlite.c++ namedExtendedErrorCode).
const EXTENDED: Record<number, string> = {
  275: "SQLITE_CONSTRAINT_CHECK",
  531: "SQLITE_CONSTRAINT_COMMITHOOK",
  3091: "SQLITE_CONSTRAINT_DATATYPE",
  787: "SQLITE_CONSTRAINT_FOREIGNKEY",
  1043: "SQLITE_CONSTRAINT_FUNCTION",
  1299: "SQLITE_CONSTRAINT_NOTNULL",
  2835: "SQLITE_CONSTRAINT_PINNED",
  1555: "SQLITE_CONSTRAINT_PRIMARYKEY",
  2579: "SQLITE_CONSTRAINT_ROWID",
  1811: "SQLITE_CONSTRAINT_TRIGGER",
  2067: "SQLITE_CONSTRAINT_UNIQUE",
  2323: "SQLITE_CONSTRAINT_VTAB",
  257: "SQLITE_ERROR_MISSING_COLLSEQ",
  513: "SQLITE_ERROR_RETRY",
  769: "SQLITE_ERROR_SNAPSHOT",
  516: "SQLITE_ABORT_ROLLBACK",
};
const EXTENDED_BY_NAME = new Map(Object.entries(EXTENDED).map(([code, name]) => [name, +code]));

/** The (extended) result code of a SQLite failure, from node:sqlite's or SQLite WASM's error. */
function resultCode(e: unknown): number | undefined {
  const err = e as { errcode?: unknown; resultCode?: unknown; message?: unknown };
  if (typeof err?.errcode === "number") return err.errcode;
  if (typeof err?.resultCode === "number") return err.resultCode;
  const m = /^(SQLITE_[A-Z_]+): sqlite3 result code (\d+)/.exec(String(err?.message ?? ""));
  if (m) return Number(m[2]);
  const name = /^(SQLITE_[A-Z_]+)\b/.exec(String(err?.message ?? ""))?.[1];
  if (name) return EXTENDED_BY_NAME.get(name) ?? PRIMARY.indexOf(name);
  return undefined;
}

/**
 * A SQLite failure worded as workerd's `dbErrorMessage`: SQLite's message, its primary code's
 * name and, when it says more, the extended code's. CellB's own refusals ("not authorized")
 * read as workerd's authorizer's; messages workerd tailors (and already worded ones) pass.
 */
export function workerdSqlMessage(e: unknown): string {
  const raw = String((e as Error)?.message ?? e);
  if (/: SQLITE_[A-Z_]+( \(extended: SQLITE_[A-Z_]+\))?$/.test(raw)) return raw;
  const refused = /^SQL error: prepare SQL cursor: (.*)$/.exec(raw)?.[1];
  if (refused !== undefined)
    return refused === "not authorized" ? "not authorized: SQLITE_AUTH" : refused;
  const message = raw
    .replace(/^SQLITE_\w+: sqlite3 result code \d+: /, "")
    .replace(/^SQL error: /, "");
  const code = resultCode(e);
  // Not SQLite's own failure (one of CellB's checks): its message.
  if (code === undefined) return message;
  const primary = PRIMARY[code & 0xff] ?? `SQLITE_UNKNOWN_ERROR_CODE(${code & 0xff})`;
  const extended = code !== (code & 0xff) ? EXTENDED[code] : undefined;
  return `${message}: ${primary}${extended ? ` (extended: ${extended})` : ""}`;
}
