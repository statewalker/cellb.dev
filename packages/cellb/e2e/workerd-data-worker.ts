/**
 * The worker P11p runs on both runtimes: a Durable Object that builds rich, seeded data (SQL
 * tables of every column type, indexes, a WITHOUT ROWID table, FTS5, blobs across page and
 * overflow boundaries, schema changes, freed pages, KV values of every structured-clone type,
 * transactions that commit and that roll back, an alarm, facets) and dumps all of it
 * canonically, so the dump taken before a handover must equal the one taken after it on the
 * other runtime.
 *
 * The data is a function of (object name, round): the test never ships it, so the payloads can
 * be large.
 */
export const DATA_WORKER = `
import { DurableObject } from "cloudflare:workers";

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function seedOf(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}
function bytes(n, r) {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (r() * 256) | 0;
  return b;
}
function hash(u8) {
  let h1 = 2166136261, h2 = 5381;
  for (let i = 0; i < u8.length; i++) {
    h1 = Math.imul(h1 ^ u8[i], 16777619);
    h2 = (Math.imul(h2, 33) + u8[i]) | 0;
  }
  return u8.length + ":" + (h1 >>> 0).toString(16) + (h2 >>> 0).toString(16);
}
const WORDS = ["alpha", "beta", "gamma", "δέλτα", "эпсилон", "ζ", "日本語", "emoji 🎉", "", "it's", "a\\nb", "tab\\tx", "\\u0001\\u001f"];
// (Not a NUL inside text: node:sqlite reads text up to its first NUL, workerd all of it;
// statewalker/cellb.dev#280.)
function text(r, n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(WORDS[(r() * WORDS.length) | 0]);
  return out.join(" ");
}
function canon(v) {
  if (v === undefined) return { undef: 1 };
  if (v === null) return null;
  switch (typeof v) {
    case "bigint": return { big: String(v) };
    case "number":
      if (Number.isNaN(v)) return { nan: 1 };
      if (Object.is(v, -0)) return { negzero: 1 };
      if (!Number.isFinite(v)) return { inf: Math.sign(v) };
      return v;
    case "string": case "boolean": return v;
  }
  if (v instanceof Date) return { date: v.getTime() };
  if (v instanceof Map) return { map: [...v].map(([k, x]) => [canon(k), canon(x)]) };
  if (v instanceof Set) return { set: [...v].map(canon) };
  if (v instanceof ArrayBuffer) return { buf: hash(new Uint8Array(v)) };
  if (ArrayBuffer.isView(v))
    return { view: v.constructor.name, h: hash(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
  if (v instanceof RegExp) return { re: String(v) };
  if (v instanceof Error) return { err: v.name + ": " + v.message };
  if (Array.isArray(v)) return v.map(canon);
  if (v instanceof String || v instanceof Number || v instanceof Boolean) return { boxed: canon(v.valueOf()) };
  return { obj: Object.keys(v).sort().map((k) => [k, canon(v[k])]) };
}
function cell(v) {
  if (v instanceof ArrayBuffer) return { blob: hash(new Uint8Array(v)) };
  if (ArrayBuffer.isView(v)) return { blob: hash(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
  return canon(v);
}
/** A structured-clone value of every kind, seeded. */
function value(r, i) {
  switch (i % 14) {
    case 0: return (r() * 1e9) | 0;
    case 1: return r() * 1e6 - 5e5;
    case 2: return text(r, 1 + ((r() * 8) | 0));
    case 3: return { nested: { a: [1, 2, { b: text(r, 2) }], n: null, u: undefined }, t: true };
    case 4: return new Map([["k", 1], [2, new Set([1, "x", null])]]);
    case 5: return new Date(Date.UTC(2020, 1, 29, 12, 0, 0, (r() * 1000) | 0));
    case 6: return bytes((r() * 3000) | 0, r);
    case 7: return BigInt("123456789012345678901234567890") * BigInt(i + 1);
    case 8: return [NaN, -0, Infinity, -Infinity, Number.MAX_SAFE_INTEGER, Number.MIN_VALUE];
    case 9: return new Float64Array([r(), r(), Math.PI]);
    case 10: return /a+b?c/gi;
    case 11: return new RangeError("bad " + i);
    case 12: return bytes(60_000 + ((r() * 40_000) | 0), r).buffer; // large: overflow pages
    default: return "x".repeat((r() * 10_000) | 0);
  }
}

export class Store extends DurableObject {
  get sql() { return this.ctx.storage.sql; }
  get kv() { return this.ctx.storage.kv; }

  /**
   * One round of changes on top of what is there; deterministic in (name, round). \`chunked\`
   * commits every few dozen statements: workerd's cluster capture fails a transaction that
   * rewrites pages SQLite already spilled to the WAL ("capture lost: a WAL write ... at 32"), so
   * on workerd a round is many commits, on CellB one large one.
   */
  async round(round, chunked = false) {
    let n = 0;
    const step = async (every = 1) => {
      if (chunked && ++n % every === 0) await this.ctx.storage.sync();
    };
    const r = rng(seedOf(this.ctx.id.name + "/" + round));
    const sql = this.sql;
    sql.exec(\`CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, price REAL, qty INTEGER, data BLOB, note TEXT
    )\`);
    sql.exec("CREATE INDEX IF NOT EXISTS items_name ON items(name)");
    sql.exec(\`CREATE TABLE IF NOT EXISTS tags (
      item INTEGER NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (item, tag)
    ) WITHOUT ROWID\`);
    sql.exec("CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(title, body)");
    // Rows of every type, blobs across the page size and into overflow pages.
    const sizes = [0, 1, 4095, 4096, 4097, 8192, 30_000, 120_000];
    const base = round * 1000;
    for (let i = 0; i < 150; i++) {
      const id = base + i;
      sql.exec(
        "INSERT INTO items (id, name, price, qty, data, note) VALUES (?, ?, ?, ?, ?, ?)",
        id,
        text(r, 3) || "-",
        i % 7 === 0 ? null : r() * 1000,
        i % 5 === 0 ? Number.MAX_SAFE_INTEGER - i : -((r() * 1e6) | 0),
        i % 11 === 0 ? null : bytes(sizes[i % sizes.length], r),
        i % 3 === 0 ? null : text(r, 20),
      );
      for (let t = 0; t < 3; t++) sql.exec("INSERT OR IGNORE INTO tags VALUES (?, ?)", id, "t" + ((r() * 9) | 0));
      await step(20);
    }
    await step();
    for (let i = 0; i < 40; i++)
      sql.exec("INSERT INTO docs (title, body) VALUES (?, ?)", "doc " + round + "." + i, text(r, 60));
    await step();
    // Updates and deletes of earlier rounds' rows: freed pages, rewritten overflow chains.
    sql.exec("UPDATE items SET qty = qty + ?, note = coalesce(note, '') || ? WHERE id % 4 = ?", round, " r" + round, round % 4);
    await step();
    sql.exec("UPDATE items SET data = ? WHERE id % 9 = ?", bytes(50_000, r), round % 9);
    await step();
    sql.exec("DELETE FROM items WHERE id % 13 = ?", round % 13);
    sql.exec("DELETE FROM tags WHERE item NOT IN (SELECT id FROM items)");
    sql.exec("DELETE FROM docs WHERE rowid % 17 = ?", round % 17);
    await step();
    // Schema changes.
    if (round === 2) {
      sql.exec("ALTER TABLE items ADD COLUMN added TEXT DEFAULT 'r2'");
      sql.exec("CREATE TABLE scratch (k TEXT PRIMARY KEY, v BLOB)");
      for (let i = 0; i < 50; i++) sql.exec("INSERT INTO scratch VALUES (?, ?)", "k" + i, bytes(5000, r));
      sql.exec("CREATE VIEW cheap AS SELECT id, name FROM items WHERE price < 100");
      sql.exec("CREATE TRIGGER tag_log AFTER INSERT ON tags BEGIN UPDATE items SET qty = qty + 1 WHERE id = NEW.item; END");
    }
    if (round === 3) {
      sql.exec("DROP TABLE scratch");
      sql.exec("CREATE INDEX items_price ON items(price) WHERE price IS NOT NULL");
    }
    // KV: values of every structured-clone type; overwrites and deletes of earlier rounds'.
    for (let i = 0; i < 120; i++) {
      this.kv.put("r" + round + "/" + String(i).padStart(3, "0"), value(r, i));
      await step(15);
    }
    for (let i = 0; i < 120; i += 7) this.kv.delete("r" + (round - 1) + "/" + String(i).padStart(3, "0"));
    this.kv.put("meta", { round, at: new Date(Date.UTC(2026, 0, round)) });
    // A transaction that commits, and one that rolls back.
    this.ctx.storage.transactionSync(() => {
      sql.exec("INSERT INTO items (id, name) VALUES (?, 'tx')", base + 900);
      this.kv.put("tx/" + round, "committed");
    });
    try {
      this.ctx.storage.transactionSync(() => {
        sql.exec("INSERT INTO items (id, name) VALUES (?, 'rolled back')", base + 901);
        this.kv.put("tx/rolled/" + round, "must not survive");
        throw new Error("roll back");
      });
    } catch {}
    await step();
    return this.digest();
  }

  /** Many small commits: one row each (workerd compacts after 64 batches). */
  async ticks(from, n) {
    for (let i = 0; i < n; i++) {
      this.sql.exec("CREATE TABLE IF NOT EXISTS ticks (n INTEGER PRIMARY KEY, at TEXT)");
      this.sql.exec("INSERT INTO ticks VALUES (?, ?)", from + i, "tick " + (from + i));
      await this.ctx.storage.sync();
    }
    return this.sql.exec("SELECT count(*) AS c FROM ticks").one().c;
  }

  /** A large database: \`mb\` MB of blobs (rows near SQLite's 2 MB limit in workerd). */
  grow(mb) {
    const r = rng(seedOf(this.ctx.id.name + "/grow"));
    this.sql.exec("CREATE TABLE IF NOT EXISTS big (id INTEGER PRIMARY KEY, data BLOB)");
    const start = this.sql.exec("SELECT coalesce(max(id), 0) AS m FROM big").one().m;
    for (let i = 1; i <= mb; i++) this.sql.exec("INSERT INTO big VALUES (?, ?)", start + i, bytes(1_000_000, r));
    return this.ctx.storage.sql.databaseSize;
  }
  /**
   * Most of it deleted: the pages go to the freelist, which databaseSize leaves out (workerd's
   * size), and the next rows reuse them. (Both runtimes refuse VACUUM inside the implicit
   * transaction, and workerd denies the auto_vacuum pragmas.)
   */
  shrink() {
    const before = this.ctx.storage.sql.databaseSize;
    this.sql.exec("DELETE FROM big WHERE id % 4 != 0");
    return { before, after: this.ctx.storage.sql.databaseSize };
  }

  /** One statement's rows (for probing what each runtime allows). */
  exec(text) {
    return this.sql.exec(text).raw().toArray();
  }

  /** The async API: multi-key put/get, list with every option, deleteAll. */
  async asyncApi(round) {
    const s = this.ctx.storage;
    const entries = {};
    for (let i = 0; i < 60; i++) entries["a" + round + ":" + String(i).padStart(2, "0")] = { i, round, s: "v".repeat(i * 10) };
    await s.put(entries);
    await s.delete(["a" + round + ":03", "a" + round + ":04"]);
    return this.listings(round);
  }
  async listings(round) {
    const s = this.ctx.storage;
    const p = "a" + round + ":";
    const keys = (m) => [...m.keys()];
    return {
      prefix: keys(await s.list({ prefix: p })),
      range: keys(await s.list({ start: p + "10", end: p + "20" })),
      reverse: keys(await s.list({ prefix: p, reverse: true, limit: 5 })),
      startAfter: keys(await s.list({ prefix: p, startAfter: p + "50" })),
      got: canon(await s.get([p + "00", p + "03", p + "59"])),
    };
  }
  async wipe() {
    await this.ctx.storage.deleteAll();
    this.kv.put("after-wipe", new Set(["only", "this"]));
    this.sql.exec("CREATE TABLE fresh (x)");
    this.sql.exec("INSERT INTO fresh VALUES (42)");
    return this.digest();
  }

  async armAt(at) {
    await this.ctx.storage.setAlarm(at);
  }
  async alarm() {
    this.kv.put("alarm/fired", (this.kv.get("alarm/fired") ?? 0) + 1);
  }

  /** Facets with their own data: a database per facet, named as workerd names its lanes. */
  async facets(round) {
    const out = {};
    for (const name of ["a", "b c", "d/e"]) {
      const f = this.ctx.facets.get(name, () => ({ class: this.ctx.exports.Leaf }));
      out[name] = await f.round(name, round);
    }
    return out;
  }

  /** Everything, canonically. */
  async digest() {
    const sql = this.sql;
    const schema = sql
      .exec("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' ORDER BY type, name")
      .toArray();
    const tables = {};
    for (const t of schema) {
      if (t.type !== "table" || /^CREATE VIRTUAL/i.test(t.sql ?? "")) continue;
      if (/^docs_/.test(t.name)) continue; // FTS5's shadow tables: checked through queries below
      const rows = sql.exec(\`SELECT * FROM "\${t.name}"\`).raw().toArray();
      tables[t.name] = rows
        .map((row) => row.map(cell))
        .map((row) => [JSON.stringify(row), row])
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([, row]) => row);
    }
    const hasDocs = schema.some((t) => t.name === "docs");
    const fts = hasDocs
      ? {
          rows: sql.exec("SELECT rowid, title, body FROM docs ORDER BY rowid").raw().toArray(),
          match: sql.exec("SELECT rowid FROM docs WHERE docs MATCH 'gamma AND beta' ORDER BY rowid").raw().toArray(),
        }
      : null;
    const views = schema.some((t) => t.name === "cheap")
      ? sql.exec("SELECT count(*) AS c FROM cheap").one().c
      : null;
    const kv = [];
    for (const [k, v] of this.kv.list()) kv.push([k, canon(v)]);
    return {
      schema,
      tables,
      fts,
      views,
      kv,
      alarm: await this.ctx.storage.getAlarm(),
      size: this.ctx.storage.sql.databaseSize,
    };
  }
}

export class Leaf extends DurableObject {
  round(name, round) {
    const r = rng(seedOf(name + "/" + round));
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS leaf (n INTEGER PRIMARY KEY, data BLOB)");
    for (let i = 0; i < 20; i++)
      this.ctx.storage.sql.exec("INSERT INTO leaf VALUES (?, ?)", round * 100 + i, bytes(3000 + i * 500, r));
    this.ctx.storage.kv.put("round", round);
    const rows = this.ctx.storage.sql.exec("SELECT n, data FROM leaf ORDER BY n").raw().toArray();
    return { round: this.ctx.storage.kv.get("round"), rows: rows.map(([n, d]) => [n, hash(new Uint8Array(d))]) };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const [, method, name] = url.pathname.split("/");
    const args = JSON.parse(url.searchParams.get("args") ?? "[]");
    const stub = env.STORE.getByName(name);
    try {
      return Response.json({ ok: await stub[method](...args) });
    } catch (e) {
      return Response.json({ error: String(e?.stack ?? e) }, { status: 500 });
    }
  },
};
`;
