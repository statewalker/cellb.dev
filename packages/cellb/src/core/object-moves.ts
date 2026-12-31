/**
 * Moving a chosen set of objects between two running runtimes (statewalker/statewalker-root#1217).
 * An object is active in one place at a time. Every step is kept in this runtime's own database
 * (`__cellb/moves`), so it can be repeated after a lost answer or a restart:
 *
 *   source  `stop(id, objects)`   no call reaches them any more; their files are the answer
 *   target  `receive(moved)`      checked and stored apart; the objects stay closed
 *   source  `handOver(id)`        from here the source never opens them by itself
 *   target  `open(id)`            their files take their place, their alarms are armed
 *
 * Before `handOver`, `cancel(id)` undoes the move on either side. After it, `takeBack(id)` makes the
 * source's kept copy active again: what the target did since is then another history, which this
 * runtime refuses. Each object carries its history, the ids of the moves it went through, and a
 * runtime takes an object it handed over only when that history continues its own.
 */
import type { ObjectFiles, OpenCellSql, SyncSqlDriver } from "../ports.js";
import { type DurableObjectId, idFromName, validateId } from "./id.js";
import { objectTables } from "./object-tables.js";

/** The runtime's own database of its moves. */
export const MOVES_DB = "__cellb/moves";

/** An object of a runtime: its storage name (a class's, or a Workflow's), and its name or id. */
export type MovableObject =
  /** Its cell key, `<storage>/<id>`. */
  | string
  /** An object of a Durable Object binding. */
  | { binding: string; name: string }
  | { binding: string; id: string | DurableObjectId }
  /** An instance of the Workflow named `workflow` (its `name` in the configuration). */
  | { workflow: string; instance: string };

/** One file of an object, by its name after the object's id (`.sqlite`, `.1.sqlite`, `.facets`). */
export interface MovedFile {
  name: string;
  bytes: Uint8Array;
  /** SHA-256 of the bytes, in hex. */
  sha256: string;
}

export interface MovedObject {
  cellKey: string;
  /** Its namespace's key: the target's must be the same, or its id would be another object's. */
  uniqueKey: string;
  /** The name it was addressed by, kept with its alarm (`ctx.id.name` when the alarm wakes it). */
  name?: string;
  /** Its alarm, in ms since the epoch. */
  alarm?: number;
  /** The moves it went through, this one last. */
  history: string[];
  /** Its databases, its facets' and their index; none for an object that stored nothing. */
  files: MovedFile[];
}

/** What `stop` answers and `receive` takes: plain data, which a port or a request can carry. */
export interface MovedObjects {
  format: "cellb-move/1";
  moveId: string;
  /** Where the objects come from, if the source said. */
  from?: string;
  /** When they stopped, as an ISO date. */
  at: string;
  objects: MovedObject[];
}

export type MoveState =
  /** Source: closed here, and not handed over yet. */
  | "stopped"
  /** Source: active elsewhere. */
  | "handed-over"
  /** Source: its copy made active again after a hand-over. */
  | "taken-back"
  /** Target: stored, closed. */
  | "received"
  /** Target: `open` stopped in the middle; only `open` again goes on from here. */
  | "opening"
  /** Target: active here. */
  | "opened"
  /** Either side: undone before the hand-over. */
  | "cancelled";

export interface MoveRecord {
  moveId: string;
  direction: "out" | "in";
  state: MoveState;
  /** When it came to this state, as an ISO date. */
  at: string;
  /** The other side, if the caller named it. */
  peer?: string;
  /** The cell keys. */
  objects: string[];
}

export interface StopOptions {
  /** This runtime's name, for the target. */
  from?: string;
  /** The target's name: calls that come to a moved object read it. */
  to?: string;
  /**
   * How long (ms) the objects' events under way, and their `waitUntil()` work, may take to finish.
   * Until they have, calls still reach the objects; after it, what still runs is cut, as by a
   * shutdown. Default 2000.
   */
  graceMs?: number;
}

/** Moves of chosen objects to and from another running runtime. */
export interface ObjectMoves {
  /**
   * Stops the objects and answers what the target takes. Repeated with the same id, it answers
   * the same again, as long as this runtime keeps its copy.
   */
  stop(
    moveId: string,
    objects: readonly MovableObject[],
    options?: StopOptions,
  ): Promise<MovedObjects>;
  /** The source's commitment: the objects are the target's. Call it once the target has them. */
  handOver(moveId: string): Promise<MoveRecord>;
  /** Stores objects a source stopped; they stay closed. All of them, or none. */
  receive(moved: MovedObjects): Promise<MoveRecord>;
  /** Makes received objects active and arms their alarms. Only once the source handed them over. */
  open(moveId: string): Promise<MoveRecord>;
  /** Undoes a move that was not handed over: the source's objects answer again; a target forgets. */
  cancel(moveId: string): Promise<MoveRecord>;
  /** Makes the copy this runtime kept active again, without the target. */
  takeBack(moveId: string): Promise<MoveRecord>;
  /** Deletes the copy this runtime kept of the objects it handed over; they stay moved. */
  deleteCopy(moveId: string): Promise<void>;
  /** What this runtime knows of a move. */
  get(moveId: string): MoveRecord | undefined;
}

/** The object is closed here: it is moving, or it moved to another place. */
export class ObjectMovedError extends Error {
  override name = "ObjectMovedError";
  readonly cellKey: string;
  /** True while the move is under way: the object may answer here again. */
  readonly moving: boolean;
  /** Where it went, if the mover said. */
  readonly to?: string;
  constructor(cellKey: string, moving: boolean, to?: string) {
    super(
      moving
        ? `Durable Object ${cellKey} is being moved`
        : `Durable Object ${cellKey} was moved${to ? ` to ${to}` : ""}`,
    );
    this.cellKey = cellKey;
    this.moving = moving;
    this.to = to;
  }
}

/** What the moves need of their runtime. */
export interface MovesHost {
  openSql: OpenCellSql;
  /** Why this runtime cannot move objects, or undefined. */
  refusal(): string | undefined;
  /** The storage name of a Durable Object binding. */
  storageOf(binding: string): string | undefined;
  /** The key of namespace `storage`, when its objects are kept in workerd's layout here. */
  uniqueKeyOf(storage: string): string | undefined;
  /** Whether nothing of the object runs: no event, no `waitUntil()` work. */
  idle(cellKey: string): boolean;
  /** Settles once something of the object that runs now has ended. */
  settled(cellKey: string): Promise<void>;
  /** Aborts the signals of the object's requests under way. */
  shutdown(cellKey: string): void;
  /** Closes the object, its databases and its facets', wherever they run. */
  close(cellKey: string): Promise<void>;
  /** The name kept with the object's alarm. */
  alarmName(cellKey: string): string | undefined;
  setAlarm(cellKey: string, at: number | null, name?: string): void;
  /**
   * Wakes an object whose work goes on from its storage (a Workflow's instance): its alarm may be
   * far off when it was stopped in a step.
   */
  resume(cellKey: string, name?: string): void;
  now(): number;
}

const MOVE_ID = /^[\w.:-]{1,200}$/;
const FILE = /^(?:\.\d{1,5})?\.sqlite$|^\.facets$/;

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS moves (move_id TEXT PRIMARY KEY, direction TEXT, state TEXT, at TEXT, peer TEXT, objects TEXT, stopped_at TEXT, origin TEXT)",
  // The objects that moved: where each is (`here`, `stopped`, `away`), by which move, and the
  // moves it went through. An object that never moved has no row.
  "CREATE TABLE IF NOT EXISTS objects (cell_key TEXT PRIMARY KEY, state TEXT, move_id TEXT, history TEXT, alarm INTEGER, name TEXT, kept INTEGER)",
  // The objects received and not opened yet, with their files.
  "CREATE TABLE IF NOT EXISTS incoming (cell_key TEXT PRIMARY KEY, move_id TEXT, history TEXT, alarm INTEGER, name TEXT)",
  "CREATE TABLE IF NOT EXISTS incoming_files (cell_key TEXT, name TEXT, bytes BLOB, PRIMARY KEY (cell_key, name))",
];

interface ObjectRow {
  state: "here" | "stopped" | "away";
  moveId: string;
  history: string[];
  alarm: number | null;
  name?: string;
  kept: boolean;
}

const sha256 = async (bytes: Uint8Array): Promise<string> =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");

const split = (cellKey: string): [storage: string, id: string] => {
  const at = cellKey.lastIndexOf("/");
  return [cellKey.slice(0, at), cellKey.slice(at + 1)];
};

export class RuntimeMoves implements ObjectMoves {
  readonly #host: MovesHost;
  #db: SyncSqlDriver | undefined;
  #closed = false;
  /** The objects closed here, by cell key: what `check` reads at every call. */
  readonly #blocked = new Map<string, { moving: boolean; to?: string }>();
  /** One step at a time. */
  #last: Promise<unknown> = Promise.resolve();

  constructor(host: MovesHost) {
    this.#host = host;
    // Moves of an earlier run: read before any object opens or any alarm fires.
    if (host.openSql.has?.(MOVES_DB) && !host.refusal()) this.#open();
  }

  /** Throws for an object that is closed here by a move. */
  check(cellKey: string): void {
    const b = this.#blocked.get(cellKey);
    if (b) throw new ObjectMovedError(cellKey, b.moving, b.to);
  }
  blocks(cellKey: string): boolean {
    return this.#blocked.has(cellKey);
  }

  /** Whether the object came here by a move. */
  received(cellKey: string): boolean {
    return !!this.#db && this.#row(cellKey) !== undefined;
  }

  close(): void {
    this.#closed = true;
    this.#db?.close();
    this.#db = undefined;
  }

  // ---------------------------------------------------------------- the steps

  stop(moveId: string, objects: readonly MovableObject[], options: StopOptions = {}) {
    return this.#step(moveId, async () => {
      const known = this.get(moveId);
      if (known) {
        if (known.direction !== "out" || !["stopped", "handed-over"].includes(known.state))
          throw this.#wrong(known, "stopped");
        return this.#answer(known);
      }
      const keys = [...new Set(objects.map((o) => this.#keyOf(o)))];
      if (!keys.length) throw new Error(`move "${moveId}": no object given`);
      for (const key of keys) this.check(key);
      await this.#finishWork(keys, moveId, options);
      const at = this.#at();
      try {
        for (const key of keys) await this.#host.close(key);
        for (const key of keys) {
          const [facet] = (await this.#files().elsewhere?.(...split(key))) ?? [];
          if (facet)
            throw new Error(
              `move "${moveId}": ${facet} keeps its data in the Dedicated Worker of its loaded Worker, which cannot move yet`,
            );
        }
        this.#transaction((db) => {
          db.exec("INSERT INTO moves VALUES (?, 'out', 'stopped', ?, ?, ?, ?, ?)", [
            moveId,
            at,
            options.to ?? null,
            JSON.stringify(keys),
            at,
            options.from ?? null,
          ]);
          for (const key of keys)
            db.exec("INSERT OR REPLACE INTO objects VALUES (?, 'stopped', ?, ?, ?, ?, 1)", [
              key,
              moveId,
              JSON.stringify(this.#row(key)?.history ?? []),
              this.#storedAlarm(key),
              this.#host.alarmName(key) ?? null,
            ]);
        });
      } catch (e) {
        // Active again as they were, their alarms too: one may have come due meanwhile.
        for (const key of keys)
          this.#activate(key, this.#storedAlarm(key), this.#host.alarmName(key));
        throw e;
      }
      return this.#answer(this.get(moveId) as MoveRecord);
    });
  }

  handOver(moveId: string) {
    return this.#step(moveId, async () => {
      const move = this.#move(moveId);
      if (move.state === "handed-over") return move;
      if (move.state !== "stopped") throw this.#wrong(move, "handed over");
      this.#transaction((db) => {
        for (const key of move.objects)
          db.exec("UPDATE objects SET state = 'away', history = ? WHERE cell_key = ?", [
            JSON.stringify([...(this.#row(key)?.history ?? []), moveId]),
            key,
          ]);
        this.#set(db, moveId, "handed-over");
      });
      for (const key of move.objects) {
        this.#blocked.set(key, { moving: false, to: move.peer });
        this.#host.setAlarm(key, null); // the target's to fire
      }
      return this.#move(moveId);
    });
  }

  receive(moved: MovedObjects) {
    return this.#step(moved?.moveId, async () => {
      if (moved.format !== "cellb-move/1")
        throw new Error(`unknown format of moved objects: ${String(moved.format)}`);
      const { moveId, objects } = moved;
      const known = this.get(moveId);
      if (known) {
        // A copy of the answer that got lost.
        if (known.direction === "in" && ["received", "opening", "opened"].includes(known.state))
          return known;
        if (known.state !== "cancelled" || known.direction !== "in")
          throw this.#wrong(known, "received");
      }
      if (!objects.length) throw new Error(`move "${moveId}" holds no object`);
      const seen = new Set<string>();
      for (const o of objects) {
        if (seen.has(o.cellKey)) throw new Error(`${o.cellKey} is given twice`);
        seen.add(o.cellKey);
        this.#assertTakes(o, moveId);
        for (const f of o.files) {
          if (!FILE.test(f.name)) throw new Error(`${o.cellKey}: "${f.name}" is not its file`);
          if ((await sha256(f.bytes)) !== f.sha256)
            throw new Error(`${o.cellKey}: ${f.name} arrived damaged`);
        }
      }
      // Checked again with nothing awaited since: a call may have made one of them meanwhile.
      for (const o of objects) this.#assertTakes(o, moveId);
      this.#transaction((db) => {
        for (const o of objects) {
          db.exec("INSERT INTO incoming VALUES (?, ?, ?, ?, ?)", [
            o.cellKey,
            moveId,
            JSON.stringify(o.history),
            o.alarm ?? null,
            o.name ?? null,
          ]);
          for (const f of o.files)
            db.exec("INSERT INTO incoming_files VALUES (?, ?, ?)", [o.cellKey, f.name, f.bytes]);
        }
        db.exec("INSERT OR REPLACE INTO moves VALUES (?, 'in', 'received', ?, ?, ?, ?, NULL)", [
          moveId,
          this.#at(),
          moved.from ?? null,
          JSON.stringify([...seen]),
          moved.at,
        ]);
      });
      for (const key of seen) this.#blocked.set(key, { moving: true });
      return this.#move(moveId);
    });
  }

  open(moveId: string) {
    return this.#step(moveId, async () => {
      const move = this.#move(moveId);
      if (move.state === "opened") return move;
      if (move.state !== "received" && move.state !== "opening") throw this.#wrong(move, "opened");
      const db = this.#open();
      const rows = db.exec(
        "SELECT cell_key, history, alarm, name FROM incoming WHERE move_id = ?",
        [moveId],
      ).rows;
      const count = db.exec("SELECT count(*) FROM incoming_files", []).rows[0][0];
      await this.#files().room?.(Number(count));
      // From the first file written there is no way back: what an earlier copy held is gone.
      this.#transaction((db) => this.#set(db, moveId, "opening"));
      for (const [key] of rows)
        this.#files().write(
          ...split(String(key)),
          db
            .exec("SELECT name, bytes FROM incoming_files WHERE cell_key = ?", [key])
            .rows.map(([name, bytes]) => [String(name), new Uint8Array(bytes as ArrayBuffer)]),
        );
      for (const [key, , alarm, name] of rows)
        this.#index(String(key), alarm as number | null, name as string | null);
      this.#transaction((db) => {
        for (const [key, history] of rows) {
          db.exec("INSERT OR REPLACE INTO objects VALUES (?, 'here', ?, ?, NULL, NULL, 1)", [
            key,
            moveId,
            history,
          ]);
          db.exec("DELETE FROM incoming_files WHERE cell_key = ?", [key]);
        }
        db.exec("DELETE FROM incoming WHERE move_id = ?", [moveId]);
        this.#set(db, moveId, "opened");
      });
      for (const [key, , alarm, name] of rows)
        this.#activate(String(key), alarm as number | null, name as string | null);
      return this.#move(moveId);
    });
  }

  cancel(moveId: string) {
    return this.#step(moveId, async () => {
      const move = this.#move(moveId);
      if (move.state === "cancelled") return move;
      if (move.state === "received") {
        this.#transaction((db) => {
          for (const key of move.objects)
            db.exec("DELETE FROM incoming_files WHERE cell_key = ?", [key]);
          db.exec("DELETE FROM incoming WHERE move_id = ?", [moveId]);
          this.#set(db, moveId, "cancelled");
        });
        for (const key of move.objects) this.#reblock(key);
        return this.#move(moveId);
      }
      if (move.state !== "stopped") throw this.#wrong(move, "cancelled");
      const rows = move.objects.map((key) => [key, this.#row(key)] as const);
      for (const [key, row] of rows) this.#index(key, row?.alarm, row?.name);
      this.#transaction((db) => {
        for (const key of move.objects)
          db.exec("UPDATE objects SET state = 'here' WHERE cell_key = ?", [key]);
        this.#set(db, moveId, "cancelled");
      });
      for (const [key, row] of rows) this.#activate(key, row?.alarm, row?.name);
      return this.#move(moveId);
    });
  }

  takeBack(moveId: string) {
    return this.#step(moveId, async () => {
      const move = this.#move(moveId);
      if (move.state === "taken-back") return move;
      if (move.state !== "handed-over") throw this.#wrong(move, "taken back");
      const rows = move.objects.map((key) => [key, this.#row(key) as ObjectRow] as const);
      for (const [key, row] of rows) {
        if (row.state !== "away" || row.moveId !== moveId || this.#incoming(key))
          throw new Error(`move "${moveId}": ${key} has moved again since`);
        if (!row.kept) throw new Error(`move "${moveId}": the copy of ${key} was deleted`);
      }
      for (const [key, row] of rows) this.#index(key, row.alarm, row.name);
      this.#transaction((db) => {
        for (const [key, row] of rows)
          db.exec("UPDATE objects SET state = 'here', history = ? WHERE cell_key = ?", [
            JSON.stringify([...row.history, `${moveId}:taken-back`]),
            key,
          ]);
        this.#set(db, moveId, "taken-back");
      });
      for (const [key, row] of rows) this.#activate(key, row.alarm, row.name);
      return this.#move(moveId);
    });
  }

  deleteCopy(moveId: string) {
    return this.#step(moveId, async () => {
      const move = this.#move(moveId);
      if (move.state !== "handed-over") throw this.#wrong(move, "forgotten");
      // An object that came back and is here, or left again, is not this move's copy any more.
      const keys = move.objects.filter((key) => {
        const row = this.#row(key);
        return row?.state === "away" && row.moveId === moveId;
      });
      // Marked first: a copy half deleted must not be taken back.
      this.#transaction((db) => {
        for (const key of keys) db.exec("UPDATE objects SET kept = 0 WHERE cell_key = ?", [key]);
      });
      for (const key of keys) this.#files().write(...split(key), []);
    });
  }

  get(moveId: string): MoveRecord | undefined {
    const db = this.#db ?? (this.#host.openSql.has?.(MOVES_DB) ? this.#open() : undefined);
    const row = db?.exec(
      "SELECT direction, state, at, peer, objects FROM moves WHERE move_id = ?",
      [moveId],
    ).rows[0];
    if (!row) return undefined;
    const [direction, state, at, peer, objects] = row as (string | null)[];
    return {
      moveId,
      direction: direction as MoveRecord["direction"],
      state: state as MoveState,
      at: at as string,
      ...(peer == null ? {} : { peer }),
      objects: JSON.parse(objects as string),
    };
  }

  // ---------------------------------------------------------------- what they are made of

  /** Waits until nothing of the objects runs, then closes them to calls at that moment. */
  async #finishWork(keys: string[], moveId: string, { graceMs = 2_000, to }: StopOptions) {
    const host = this.#host;
    const block = () => {
      for (const key of keys) this.#blocked.set(key, { moving: true, to });
    };
    const within = async (ms: number) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const out = new Promise<"out">((r) => {
        timer = setTimeout(() => r("out"), ms);
      });
      try {
        for (;;) {
          // Nothing awaited between this answer and `block()`: no event starts in between.
          if (keys.every((key) => host.idle(key))) return true;
          const busy = keys.filter((key) => !host.idle(key));
          if ((await Promise.race([out, Promise.all(busy.map((k) => host.settled(k)))])) === "out")
            return false;
        }
      } finally {
        clearTimeout(timer);
      }
    };
    if (await within(graceMs)) return block();
    // Their time is over: no new event, and the requests under way see their signal abort.
    block();
    for (const key of keys) host.shutdown(key);
    await within(Math.min(graceMs, 250));
    if (this.#closed) throw new Error(`move "${moveId}": the runtime closed`);
  }

  /** What `stop` answers, read from the closed objects' files. */
  async #answer(move: MoveRecord): Promise<MovedObjects> {
    const row = this.#open().exec("SELECT stopped_at, origin FROM moves WHERE move_id = ?", [
      move.moveId,
    ]).rows[0];
    const objects: MovedObject[] = [];
    for (const cellKey of move.objects) {
      const object = this.#row(cellKey);
      if (!object?.kept || object.moveId !== move.moveId || object.state === "here")
        throw new Error(`move "${move.moveId}": the copy of ${cellKey} is not kept any more`);
      const { history, alarm, name } = object;
      const files: MovedFile[] = [];
      for (const [file, bytes] of this.#files().read(...split(cellKey)))
        files.push({ name: file, bytes, sha256: await sha256(bytes) });
      objects.push({
        cellKey,
        uniqueKey: this.#uniqueKey(split(cellKey)[0]),
        ...(name === undefined ? {} : { name }),
        ...(alarm === null ? {} : { alarm }),
        history: history.at(-1) === move.moveId ? history : [...history, move.moveId],
        files,
      });
    }
    return {
      format: "cellb-move/1",
      moveId: move.moveId,
      ...(row[1] == null ? {} : { from: String(row[1]) }),
      at: String(row[0]),
      objects,
    };
  }

  /** Throws unless this runtime can take object `o`. */
  #assertTakes(o: MovedObject, moveId: string): void {
    const [storage, id] = split(o.cellKey);
    const uniqueKey = this.#uniqueKey(storage);
    if (uniqueKey !== o.uniqueKey)
      throw new Error(
        `${o.cellKey}: its namespace is "${o.uniqueKey}" on the source and "${uniqueKey}" here`,
      );
    validateId(uniqueKey, id);
    if (o.history.at(-1) !== moveId) throw new Error(`${o.cellKey}: its history ends elsewhere`);
    const pending = this.#incoming(o.cellKey);
    if (pending) throw new Error(`${o.cellKey} is already received by move "${pending}"`);
    const row = this.#row(o.cellKey);
    if (row?.state === "away") {
      // Its own older copy, when the object went on from there. Else it is another history: one
      // this runtime took back, or handed to somebody else since.
      const last = row.history.at(-1) as string;
      if (!o.history.slice(0, -1).includes(last))
        throw new Error(
          `${o.cellKey} does not continue what this runtime has: it left here by move "${last}"`,
        );
    } else if (row || this.#host.openSql.has?.(o.cellKey))
      throw new Error(`${o.cellKey} is already an object of this runtime`);
  }

  #keyOf(o: MovableObject): string {
    let storage: string;
    let id: string;
    if (typeof o === "string") [storage, id] = split(o);
    else if ("workflow" in o) {
      storage = `miniflare-workflows-${o.workflow}`;
      id = idFromName(this.#uniqueKey(storage), o.instance).toString();
    } else {
      const bound = this.#host.storageOf(o.binding);
      if (bound === undefined) throw new Error(`no Durable Object binding named "${o.binding}"`);
      storage = bound;
      id = "id" in o ? String(o.id) : idFromName(this.#uniqueKey(storage), o.name).toString();
    }
    validateId(this.#uniqueKey(storage), id);
    return `${storage}/${id}`;
  }

  #uniqueKey(storage: string): string {
    const key = this.#host.uniqueKeyOf(storage);
    if (key === undefined) throw new Error(`no namespace of objects "${storage}" to move`);
    return key;
  }

  /**
   * Writes an object's alarm into its namespace's index before its new state is committed: a stop
   * after the commit then finds it at the next start. A closed object's alarm does not run.
   */
  #index(cellKey: string, alarm?: number | null, name?: string | null): void {
    if (alarm != null) this.#host.setAlarm(cellKey, alarm, name ?? undefined);
  }
  #activate(cellKey: string, alarm?: number | null, name?: string | null): void {
    this.#blocked.delete(cellKey);
    if (alarm == null) return;
    this.#host.setAlarm(cellKey, alarm, name ?? undefined); // armed: it may have come due closed
    this.#host.resume(cellKey, name ?? undefined);
  }

  /** The alarm in a closed object's own database, which decides (the index is a hint). */
  #storedAlarm(cellKey: string): number | null {
    if (!this.#host.openSql.has?.(cellKey)) return null;
    const db = this.#host.openSql(cellKey);
    try {
      return objectTables("workerd", cellKey).storedAlarm((sql, params = []) =>
        db.exec(sql, params),
      );
    } finally {
      db.close();
    }
  }

  #files(): ObjectFiles {
    return this.#host.openSql.objectFiles as ObjectFiles; // `refusal()` asked for it
  }

  #row(cellKey: string): ObjectRow | undefined {
    const row = this.#open().exec(
      "SELECT state, move_id, history, alarm, name, kept FROM objects WHERE cell_key = ?",
      [cellKey],
    ).rows[0];
    return (
      row && {
        state: row[0] as ObjectRow["state"],
        moveId: String(row[1]),
        history: JSON.parse(String(row[2])),
        alarm: row[3] == null ? null : Number(row[3]),
        ...(row[4] == null ? {} : { name: String(row[4]) }),
        kept: !!row[5],
      }
    );
  }
  /** The move that brought `cellKey` and is not opened yet. */
  #incoming(cellKey: string): string | undefined {
    const row = this.#open().exec("SELECT move_id FROM incoming WHERE cell_key = ?", [cellKey])
      .rows[0];
    return row && String(row[0]);
  }
  #reblock(cellKey: string): void {
    const row = this.#row(cellKey);
    if (!row || row.state === "here") this.#blocked.delete(cellKey);
    else
      this.#blocked.set(cellKey, {
        moving: row.state === "stopped",
        to: this.get(row.moveId)?.peer,
      });
  }

  #move(moveId: string): MoveRecord {
    const move = this.get(moveId);
    if (!move) throw new Error(`this runtime knows no move "${moveId}"`);
    return move;
  }
  #wrong(move: MoveRecord, wanted: string): Error {
    return new Error(`move "${move.moveId}" cannot be ${wanted}: it is ${move.state}`);
  }
  #set(db: SyncSqlDriver, moveId: string, state: MoveState): void {
    db.exec("UPDATE moves SET state = ?, at = ? WHERE move_id = ?", [state, this.#at(), moveId]);
  }
  #at(): string {
    return new Date(this.#host.now()).toISOString();
  }

  #step<T>(moveId: string, fn: () => Promise<T>): Promise<T> {
    const run = this.#last.then(async () => {
      const refusal = this.#host.refusal();
      if (refusal) throw new Error(`this runtime cannot move objects: ${refusal}`);
      if (this.#closed) throw new Error("the runtime is closed");
      if (typeof moveId !== "string" || !MOVE_ID.test(moveId))
        throw new Error("a move's id is 1 to 200 letters, digits, or any of _ . : -");
      await this.#host.openSql.room?.(MOVES_DB);
      return fn();
    });
    this.#last = run.catch(() => {});
    return run;
  }

  #transaction(fn: (db: SyncSqlDriver) => void): void {
    const db = this.#open();
    db.exec("BEGIN IMMEDIATE", []);
    try {
      fn(db);
      db.exec("COMMIT", []);
    } catch (e) {
      db.exec("ROLLBACK", []);
      throw e;
    }
  }

  #open(): SyncSqlDriver {
    if (this.#db) return this.#db;
    if (this.#closed) throw new Error("the runtime is closed");
    const db = this.#host.openSql(MOVES_DB);
    for (const sql of SCHEMA) db.exec(sql, []);
    this.#db = db;
    for (const [key] of db.exec("SELECT cell_key FROM objects WHERE state <> 'here'", []).rows)
      this.#reblock(String(key));
    for (const [key] of db.exec("SELECT cell_key FROM incoming", []).rows)
      this.#blocked.set(String(key), { moving: true });
    return db;
  }
}
