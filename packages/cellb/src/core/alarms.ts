import type { Clock, SyncSqlDriver } from "../ports.js";

/** The longest delay setTimeout takes (2^31 - 1 ms, about 24.8 days). */
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface AlarmEntry {
  cellKey: string;
  className: string;
  idHex: string;
  at: number;
  /** The name the object was addressed by (`idFromName`), for `ctx.id.name` when it wakes. */
  name?: string;
}

/**
 * Runtime-wide alarm scheduler. Every object's alarm lives in its own `_cf_METADATA`
 * (the truth); this index — one small SQLite database next to the cells — lets a
 * restarted runtime wake objects whose alarms are due without anyone touching them
 * (catch-up after a crash, a closed tab or a frozen page).
 */
export class AlarmScheduler {
  readonly #timers = new Map<string, unknown>();
  readonly #clock: Clock;
  readonly #openIndex?: () => SyncSqlDriver;
  #indexDb: SyncSqlDriver | null | undefined;
  readonly #fire: (e: AlarmEntry) => Promise<void>;
  readonly #openNamespaceIndex?: (storage: string) => SyncSqlDriver | undefined;
  readonly #namespaces?: () => Iterable<string>;
  readonly #indexExists?: () => boolean;
  /** workerd's indexes, one per namespace (`metadata.sqlite`), by storage name; null: none. */
  readonly #nsIndexes = new Map<string, SyncSqlDriver | null>();

  constructor(opts: {
    clock: Clock;
    openIndex?: () => SyncSqlDriver;
    /**
     * workerd's layout: a namespace's own index (`_cf_ALARM` of its metadata.sqlite), opened
     * for each of `namespaces` at restore(); a namespace without one uses `openIndex`'s.
     */
    openNamespaceIndex?: (storage: string) => SyncSqlDriver | undefined;
    namespaces?: () => Iterable<string>;
    /** Whether `openIndex`'s index exists: restore() opens (and so creates) none that does not. */
    indexExists?: () => boolean;
    fire: (e: AlarmEntry) => Promise<void>;
  }) {
    this.#indexExists = opts.indexExists;
    this.#clock = opts.clock;
    this.#openIndex = opts.openIndex;
    this.#openNamespaceIndex = opts.openNamespaceIndex;
    this.#namespaces = opts.namespaces;
    this.#fire = opts.fire;
  }

  /** The namespace's own index (workerd's `_cf_ALARM`), if it has one. */
  #nsIndex(storage: string): SyncSqlDriver | undefined {
    let db = this.#nsIndexes.get(storage);
    if (db === undefined) {
      try {
        db = this.#openNamespaceIndex?.(storage) ?? null;
      } catch {
        db = null;
      }
      this.#nsIndexes.set(storage, db);
    }
    return db ?? undefined;
  }

  /**
   * The index is opened lazily and is best effort: if it cannot be opened (e.g. another
   * process holds it in EXCLUSIVE locking mode) alarms still fire for live objects; only
   * the catch-up after a restart is lost for this runtime.
   */
  get #index(): SyncSqlDriver | undefined {
    if (this.#indexDb === undefined) {
      try {
        const db = this.#openIndex?.() ?? null;
        db?.exec(
          "CREATE TABLE IF NOT EXISTS alarms (cell_key TEXT PRIMARY KEY, class_name TEXT, id_hex TEXT, at INTEGER, name TEXT)",
          [],
        );
        // An index from before the name column: the column added.
        if (db && !db.exec("PRAGMA table_info(alarms)", []).rows.some((r) => r[1] === "name"))
          db.exec("ALTER TABLE alarms ADD COLUMN name TEXT", []);
        this.#indexDb = db;
      } catch {
        this.#indexDb = null;
      }
    }
    return this.#indexDb ?? undefined;
  }

  /** Re-arms every alarm recorded in the index (due ones fire at once). */
  restore(): void {
    for (const storage of this.#namespaces?.() ?? []) {
      const db = this.#nsIndex(storage);
      if (!db) continue;
      // Nanoseconds exceed JS's safe integers: read as text.
      for (const [idHex, at, name] of db.exec(
        "SELECT actor_id, CAST(scheduled_time AS TEXT), actor_name FROM _cf_ALARM WHERE scheduled_time IS NOT NULL",
        [],
      ).rows)
        this.#arm({
          cellKey: `${storage}/${idHex}`,
          className: storage,
          idHex: String(idHex),
          at: Number(BigInt(String(at)) / 1_000_000n),
          ...(name == null ? {} : { name: String(name) }),
        });
    }
    // The runtime's own index, of the namespaces without one of their own.
    if (this.#indexExists && !this.#indexExists()) return;
    for (const [cellKey, className, idHex, at, name] of this.#index?.exec(
      "SELECT cell_key, class_name, id_hex, at, name FROM alarms",
      [],
    ).rows ?? [])
      this.#arm({
        cellKey: String(cellKey),
        className: String(className),
        idHex: String(idHex),
        at: Number(at),
        ...(name == null ? {} : { name: String(name) }),
      });
  }

  /** The name kept with an object's alarm, in its namespace's index. */
  nameOf(cellKey: string): string | undefined {
    const slash = cellKey.lastIndexOf("/");
    const name = this.#nsIndex(cellKey.slice(0, slash))?.exec(
      "SELECT actor_name FROM _cf_ALARM WHERE actor_id = ?",
      [cellKey.slice(slash + 1)],
    ).rows[0]?.[0];
    return name == null ? undefined : String(name);
  }

  set(entry: Omit<AlarmEntry, "at">, at: number | null): void {
    this.#clear(entry.cellKey);
    const ns = this.#nsIndex(entry.className);
    if (ns) {
      // As workerd's AlarmStore: the name kept when the new row carries none.
      if (at === null) ns.exec("DELETE FROM _cf_ALARM WHERE actor_id = ?", [entry.idHex]);
      else
        ns.exec(
          "INSERT INTO _cf_ALARM VALUES(?, ?, ?) ON CONFLICT DO UPDATE SET scheduled_time = excluded.scheduled_time, actor_name = COALESCE(excluded.actor_name, _cf_ALARM.actor_name)",
          [entry.idHex, BigInt(Math.trunc(at)) * 1_000_000n, entry.name ?? null],
        );
    } else if (at === null) {
      this.#index?.exec("DELETE FROM alarms WHERE cell_key = ?", [entry.cellKey]);
    } else
      this.#index?.exec("INSERT OR REPLACE INTO alarms VALUES (?, ?, ?, ?, ?)", [
        entry.cellKey,
        entry.className,
        entry.idHex,
        at,
        entry.name ?? null,
      ]);
    if (at !== null) this.#arm({ ...entry, at });
  }

  /**
   * A timer waits at most `MAX_TIMER_MS`: Node's setTimeout fires a longer delay after 1 ms,
   * which woke an alarm set weeks ahead every millisecond. Further-off alarms wait in steps
   * and fire once, when due.
   */
  #arm(e: AlarmEntry): void {
    this.#clear(e.cellKey);
    const delay = Math.max(0, e.at - this.#clock.now());
    this.#timers.set(
      e.cellKey,
      this.#clock.setTimeout(
        () => {
          this.#timers.delete(e.cellKey);
          if (this.#clock.now() < e.at) this.#arm(e);
          else void this.#fire(e);
        },
        Math.min(delay, MAX_TIMER_MS),
      ),
    );
  }

  #clear(cellKey: string): void {
    const t = this.#timers.get(cellKey);
    if (t !== undefined) this.#clock.clearTimeout(t);
    this.#timers.delete(cellKey);
  }

  stop(): void {
    for (const t of this.#timers.values()) this.#clock.clearTimeout(t);
    this.#timers.clear();
  }

  /** Closes the index database (after the objects that record into it have closed). */
  close(): void {
    this.stop();
    const db = this.#indexDb;
    this.#indexDb = null; // stays closed: later records are dropped
    db?.close();
    for (const [storage, ns] of this.#nsIndexes) {
      ns?.close();
      this.#nsIndexes.set(storage, null);
    }
  }
}
