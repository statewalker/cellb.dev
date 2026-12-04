import type { DurableObjectId } from "./id.js";

/**
 * Where an import from another runtime stands in a cell (statewalker/cellb.dev#325):
 * - `none`: no import ever started in it;
 * - `started`: one started and did not finish, so the cell holds part of the source's data;
 * - `done`: it finished, or the cell needs none (an object this runtime created itself).
 */
export type CellSeedState = "none" | "started" | "done";

/**
 * A cell before its object's first construction, as a seed sees it: its database, KV and alarm,
 * written through the storage's internal path, in the cell's format (celld's or workerd's).
 * What it writes becomes durable on `commit()`, as an event's writes do, through the cell's
 * log or backup.
 */
export interface CellSeed {
  readonly id: DurableObjectId;
  /** The import marker, kept in `_cf_IMPORT`, which `storage.deleteAll()` does not remove. */
  readonly state: CellSeedState;
  setState(state: CellSeedState): void;
  /** True when the cell holds any table of the object's own, a KV entry or an alarm. */
  hasData(): boolean;
  /** Removes the object's tables, views, KV entries and alarm (an earlier partial import). */
  reset(): void;
  /** Runs one statement on the cell's database, without the `_cf_` and transaction checks. */
  exec(sql: string, params?: unknown[]): { rows: unknown[][] };
  /** A KV entry, as `ctx.storage.put(key, value)` writes it. */
  kvPut(key: string, value: unknown): void;
  /** The alarm, as `ctx.storage.setAlarm(at)` sets it (null deletes it). */
  setAlarm(at: number | null): void;
  /** Commits what was written since the last commit, and waits until it is durable. */
  commit(): Promise<void>;
}

/**
 * Fills a cell before its object's first construction. It runs once per opening of the cell,
 * behind the closed input gate: events wait until it settles. If it throws, the object does not
 * start, its waiting events fail with the cause, and the next event opens the cell and runs the
 * seed again.
 */
export type SeedFn = (cell: CellSeed) => Promise<void>;

/** The seed of one cell of a runtime, or undefined for none. */
export type SeedCell = (cell: {
  className: string;
  binding: string;
  id: DurableObjectId;
  cellKey: string;
}) => SeedFn | undefined;

/** cellb's own bookkeeping (not in celld or workerd): the import marker of a cell. */
export const IMPORT_TABLE =
  "CREATE TABLE IF NOT EXISTS _cf_IMPORT (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL)";
