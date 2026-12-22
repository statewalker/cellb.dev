/**
 * A project's compatibility flags as workerd compiles a compatibility date and a list of flags
 * (workerd's src/workerd/io/compat-date/compile.rs), over the table of the pinned workerd's flags
 * (compatibility-flag-table.ts, generated from its compatibility-date.capnp):
 *
 * - a flag is on when the list names it, or when the date is its enable date or later (any date,
 *   for a flag on at all dates) and the list does not name its disable flag;
 * - a flag implied by others from a date (`$impliedByAfterDate`) is also on when one of them is,
 *   the date is that date or later and the list does not name its disable flag; implications are
 *   applied in the table's order, so a flag implied by an implied flag declared before it is on.
 *
 * Names workerd does not know are left out (workerd refuses them; CellB reports them, wrangler.ts).
 * A project without a date compiles as one with the oldest date.
 */
import {
  ALWAYS_ON_FLAGS,
  COMPATIBILITY_FLAG_ORDINALS,
  COMPATIBILITY_FLAG_TABLE,
  NODE_MODULE_FLAGS,
} from "./compatibility-flag-table.js";

/** One flag of the table. */
export interface CompatibilityFlagInfo {
  /** The name that turns it on (`$compatEnableFlag`). */
  enable: string;
  /** The name that turns it off (`$compatDisableFlag`). */
  disable?: string;
  /** The first compatibility date it is on (`$compatEnableDate`), or `*`: every date. */
  date?: string;
  /** `$impliedByAfterDate`: on when one of `flags` is and the date is `date` or later. */
  impliedBy: { flags: string[]; date: string }[];
  /** Its field number in the schema (`@<n>`): `Cloudflare.compatibilityFlags`' order. */
  ordinal: number;
}

let table: CompatibilityFlagInfo[] | undefined;

/** The pinned workerd's flags, in workerd's code order. */
export function compatibilityFlagTable(): readonly CompatibilityFlagInfo[] {
  if (table) return table;
  const ordinals = COMPATIBILITY_FLAG_ORDINALS.split(" ").map(Number);
  table = COMPATIBILITY_FLAG_TABLE.trim()
    .split("\n")
    .map((line, i) => {
      const [enable, disable, date, ...implied] = line.trim().split(" ");
      return {
        enable,
        ...(disable !== "-" && { disable }),
        ...(date !== "-" && { date }),
        impliedBy: implied.map((rule) => {
          const at = rule.lastIndexOf("@");
          return { flags: rule.slice(0, at).split(","), date: rule.slice(at + 1) };
        }),
        ordinal: ordinals[i],
      };
    });
  return table;
}

/** Every name of the table, enable and disable ones. */
let names: Set<string> | undefined;
export function isCompatibilityFlagName(name: string): boolean {
  names ??= new Set(
    compatibilityFlagTable().flatMap((f) => (f.disable ? [f.enable, f.disable] : [f.enable])),
  );
  return names.has(name);
}

const compiled = new Map<string, ReadonlySet<string>>();

/**
 * The enable names of the flags that are on for `date` and `flags`, over the pinned workerd's
 * table (or `flagTable`: conformance/workerd-matrix.ts compiles over the capnp copy it parses).
 */
export function compileCompatibilityFlags(
  date: string | undefined,
  flags: readonly string[] | undefined,
  flagTable?: readonly CompatibilityFlagInfo[],
): ReadonlySet<string> {
  const key = `${date ?? ""}|${(flags ?? []).join(",")}`;
  const known = flagTable ? undefined : compiled.get(key);
  if (known) return known;
  const named = new Set(flags ?? []);
  const day = date ?? "";
  const on = new Set<string>();
  const implied: [string, string[]][] = [];
  for (const f of flagTable ?? compatibilityFlagTable()) {
    const disabled = f.disable !== undefined && named.has(f.disable);
    if (!disabled)
      for (const rule of f.impliedBy) if (day >= rule.date) implied.push([f.enable, rule.flags]);
    const byDate = f.date === "*" || (f.date !== undefined && day >= f.date);
    if (named.has(f.enable) || (byDate && !disabled)) on.add(f.enable);
  }
  for (const [flag, by] of implied) if (by.some((b) => on.has(b))) on.add(flag);
  if (flagTable) return on;
  if (compiled.size > 256) compiled.clear();
  compiled.set(key, on);
  return on;
}

/** The flags `flags` names both ways, as [enable, disable] (workerd's "mutually contradictory"). */
export function contradictoryCompatibilityFlags(
  flags: readonly string[] | undefined,
): [string, string][] {
  const named = new Set(flags ?? []);
  return compatibilityFlagTable()
    .filter((f) => f.disable !== undefined && named.has(f.enable) && named.has(f.disable))
    .map((f) => [f.enable, f.disable as string]);
}

let schemaOrder: readonly string[] | undefined;

/**
 * workerd's `Cloudflare.compatibilityFlags` for the flags `on` (compileCompatibilityFlags): an
 * object with no prototype holding every enable flag of the schema, experimental ones too, in the
 * schema's field order (global-scope.c++'s `getCompatibilityFlags`), each `true` if on, else
 * `false`; frozen, so a flag cannot change. Disable names are not in it. A new object each call:
 * each Worker has its own.
 */
export function compatibilityFlagsObject(
  on: ReadonlySet<string>,
): Readonly<Record<string, boolean>> {
  schemaOrder ??= [...compatibilityFlagTable()]
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((f) => f.enable);
  const flags: Record<string, boolean> = Object.create(null);
  for (const name of schemaOrder) flags[name] = on.has(name);
  return Object.freeze(flags);
}

/** A flag CellB behaves as with on that a Worker's date leaves off (`alwaysOnFlagsOffByDate`). */
export interface FlagOffByDate {
  /** Its enable name. */
  flag: string;
  /** The first compatibility date it is on from, for the Worker's flags. */
  from: string;
  /** The flag that turns it on from `from` (`$impliedByAfterDate`), when its own date does not. */
  with?: string;
}

let alwaysOn: Set<string> | undefined;
let nodeModules: Set<string> | undefined;
let flagDates: string[] | undefined;

/**
 * The legacy module registry's own flags: the new one reads none of them (new_module_registry's
 * comment in compatibility-date.capnp), so under it a date that leaves one off changes nothing.
 */
const LEGACY_REGISTRY_FLAGS = new Set([
  "export_commonjs_default",
  "require_returns_default_export",
  "throw_on_unrecognized_import_assertion",
  "disable_top_level_await_in_require",
]);

/**
 * The flags CellB behaves as with on whatever the date and flags that `date` leaves off but a
 * later date turns on, for a Worker with `flags`, in workerd's code order, each with the first
 * such date: its enable date, or the date a flag the Worker has (or one that date turns on)
 * implies it from. They are `ALWAYS_ON_FLAGS` (the compatibility matrix's `differs` as enabled),
 * the Node.js modules among them only under nodejs_compat or nodejs_compat_v2, the legacy module
 * registry's only without the new one. A flag no date turns on is not one (one only naming it
 * turns on, or one off by the Worker's flags: its disable name is reported as a flag CellB does
 * not honour).
 */
export function alwaysOnFlagsOffByDate(
  date: string,
  flags: readonly string[] | undefined,
): FlagOffByDate[] {
  const table = compatibilityFlagTable();
  alwaysOn ??= new Set(ALWAYS_ON_FLAGS.split(" ").filter(Boolean));
  nodeModules ??= new Set(NODE_MODULE_FLAGS.split(" ").filter(Boolean));
  flagDates ??= [
    ...new Set(
      table.flatMap((f) => [
        ...(f.date !== undefined && f.date !== "*" ? [f.date] : []),
        ...f.impliedBy.map((rule) => rule.date),
      ]),
    ),
  ].sort();
  const now = compileCompatibilityFlags(date, flags);
  const nodeCompat = now.has("nodejs_compat") || now.has("nodejs_compat_v2");
  const newRegistry = now.has("new_module_registry") && !now.has("python_workers");
  const cellbOn = (f: CompatibilityFlagInfo) =>
    alwaysOn?.has(f.enable) &&
    (nodeCompat || !nodeModules?.has(f.enable)) &&
    !(newRegistry && LEGACY_REGISTRY_FLAGS.has(f.enable));
  const pending = new Set(table.filter((f) => cellbOn(f) && !now.has(f.enable)));
  const from = new Map<CompatibilityFlagInfo, FlagOffByDate>();
  for (const day of flagDates) {
    if (!pending.size) break;
    if (day <= date) continue;
    // Uncached: these dates are not the Worker's.
    const on = compileCompatibilityFlags(day, flags, table);
    for (const f of pending) {
      if (!on.has(f.enable)) continue;
      pending.delete(f);
      const byDate = f.date !== undefined && f.date <= day;
      const by = byDate
        ? undefined
        : f.impliedBy
            .find((rule) => rule.date <= day && rule.flags.some((b) => on.has(b)))
            ?.flags.find((b) => on.has(b));
      from.set(f, { flag: f.enable, from: day, ...(by !== undefined && { with: by }) });
    }
  }
  return table.flatMap((f) => from.get(f) ?? []);
}

/** A flag a Worker names that its date turns on anyway (`redundantCompatibilityFlags`). */
export interface RedundantFlag {
  /** Its enable name. */
  flag: string;
  /** The date it is on from (its `$compatEnableDate`); none for a flag on at every date. */
  from?: string;
}

/**
 * The enable flags `flags` names that `date` turns on by itself (not through another flag), in
 * workerd's code order. workerd warns about each as it starts the Worker (compile.rs
 * `report_field`, `redundantFlagWarning`) and runs it.
 */
export function redundantCompatibilityFlags(
  date: string | undefined,
  flags: readonly string[] | undefined,
): RedundantFlag[] {
  const named = new Set(flags ?? []);
  const day = date ?? "";
  return compatibilityFlagTable()
    .filter(
      (f) => named.has(f.enable) && (f.date === "*" || (f.date !== undefined && day >= f.date)),
    )
    .map((f) => (f.date === "*" ? { flag: f.enable } : { flag: f.enable, from: f.date }));
}

/** workerd's warning about a flag the date turns on anyway, as `workerd serve` prints it. */
export function redundantFlagWarning({ flag, from }: RedundantFlag): string {
  return from === undefined
    ? `The compatibility flag ${flag} is the default, so does not need to be specified anymore.`
    : `The compatibility flag ${flag} became the default as of ${from} so does not need to be specified anymore.`;
}
