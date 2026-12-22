/**
 * The compatibility matrix of CellB against the real `workerd serve`, feature by feature and
 * scenario by scenario, written to docs/workerd-matrix.md:
 *   npx tsx conformance/workerd-matrix.ts
 * It is built from what the tests already hold, so it cannot drift: the scenarios
 * (scenarios.ts: their judges, known gaps and `celldOnly` reasons), the recordings of `workerd
 * serve` (golden-workerd-serve/) and the scenarios where CellB still answers otherwise
 * (workerd-serve-differs.ts). P73 keeps that list honest (a pinned scenario that starts to agree
 * turns red), and test/workerd-matrix.test.ts fails when the committed page is not this file's
 * output.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { compileCompatibilityFlags } from "../src/project/compatibility-flags.js";
import {
  type CompatFlag,
  type CompatStatus,
  capnpFile,
  type FlagStatus,
  flagTableFile,
  parseCompatFlags,
  readCapnpCopy,
  renderFlagTableModule,
  STATUS,
} from "./compat-flags.js";
import { type Scenario, scenarios } from "./scenarios.js";
import { differs } from "./workerd-serve-differs.js";

const here = import.meta.dirname;

/** Features in the order the page shows them; a scenario belongs to the first that claims it. */
const FEATURES: [feature: string, claims: (name: string, s: Scenario) => boolean][] = [
  ["Workflows", (n) => n.startsWith("workflow")],
  ["Queues", (n) => n.startsWith("queues")],
  ["KV", (n) => n.startsWith("kv") || n === "wd-sync-kv" || n === "wd-actor-kv"],
  ["D1", (n) => n.startsWith("d1") || n === "sql-ingest"],
  ["R2", (n) => n.startsWith("r2")],
  ["Static assets", (n) => n.includes("assets")],
  ["Cron triggers", (n) => n === "cron"],
  [
    "Durable Object alarms",
    (n) => n.startsWith("alarm") || n.startsWith("wd-actor-alarms") || n.includes("deletes-alarm"),
  ],
  ["Durable Object SQL storage", (n) => n.startsWith("wd-sql")],
  [
    "WebSockets, hibernation",
    (n) => n.startsWith("ws") || n.startsWith("wd-websocket") || n === "wsecho",
  ],
  ["Durable Object facets", (n) => n.startsWith("facets") || n.startsWith("facet-rpc")],
  [
    "Dynamic Workers (Worker Loader)",
    (n) =>
      n.startsWith("wd-worker-loader") ||
      n.startsWith("isolation-api") ||
      n.startsWith("loader-") ||
      n === "dynamic-worker-tails",
  ],
  [
    "RPC (stubs, pipelining, streams)",
    (n) =>
      n === "rpc" ||
      n.includes("rpc") ||
      n.includes("pipeline") ||
      n === "wd-stub-storage" ||
      n === "workers-module",
  ],
  ["HTMLRewriter", (n) => n.startsWith("html-rewriter")],
  ["Node.js compatibility", (n) => n === "node-compat" || n === "wd-als" || n.startsWith("als-")],
  ["Compatibility flags", (n) => n.startsWith("compat-")],
  ["Vectorize-style search", (n) => n === "vectordb"],
  [
    "Durable Objects / cells",
    (n) =>
      ["counter", "async", "do-ids", "storage-details", "runtime-api"].includes(n) ||
      n.startsWith("do-cross-request-promises") ||
      n.startsWith("do-reset") ||
      n.startsWith("wd-actor") ||
      n.startsWith("wd-durable-object") ||
      n.startsWith("miniflare2"),
  ],
  ["Workers (stateless handlers)", () => true],
];

export const featureOf = (name: string) =>
  (FEATURES.find(([, claims]) => claims(name, scenarios[name])) as (typeof FEATURES)[number])[0];

const recorded = (name: string) => existsSync(join(here, "golden-workerd-serve", `${name}.json`));

/** Why `workerd serve` has no recording: the first wrangler field it refuses. */
function notRecordedWhy(name: string): string {
  const project = scenarios[name].project ?? name;
  const dirs = [join(here, "projects", project), join(here, "celld-examples", project)];
  const wd = join(here, "workerd-tests", project);
  const config = [...dirs, wd].map((d) => join(d, "wrangler.jsonc")).find((f) => existsSync(f));
  const text = config ? readFileSync(config, "utf8") : "";
  for (const field of ["worker_loaders", "services", "facets", "vectorize", "tail_consumers"]) {
    if (text.includes(`"${field}"`)) return `workerd serve refuses \`${field}\``;
  }
  if (/sqlite_vec/.test(text)) return "workerd serve has no `sqlite_vec`";
  return "workerd serve refuses the project";
}

const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");

/**
 * Whose recording judges the scenario in Node and Chromium: workerd's, or celld's where workerd
 * cannot run the project at all (with why). A known gap against workerd through Miniflare is shown
 * here, as `workerd serve`'s are in the column before.
 */
const judgeOf = (s: Scenario) =>
  s.judge === "workerd-serve"
    ? "workerd serve"
    : s.judge === "workerd"
      ? `workerd (Miniflare)${s.knownGap ? `; differs: ${cell(s.knownGap)}` : ""}`
      : `celld 0.6.3, as workerd cannot run it: ${cell(s.celldOnly ?? "no reason given")}`;

/** Scenarios by judge: what the matrix counts, and the site's pages state (verdictOf). */
export interface ScenarioCounts {
  scenarios: number;
  /** Recorded by `workerd serve`. */
  recorded: number;
  /** Of those, the ones CellB gives the same answers (not pinned in workerd-serve-differs.ts). */
  alike: number;
  /** Not recordable by `workerd serve`, judged by the same workerd through Miniflare. */
  miniflare: number;
  /** Of those, the ones CellB passes (no known gap). */
  miniflareAlike: number;
  /** Judged by celld 0.6.3, as workerd cannot run them. */
  celld: number;
}

function countsOf(list: string[]): ScenarioCounts {
  const viaMiniflare = list.filter((n) => !recorded(n) && scenarios[n].judge === "workerd");
  const rec = list.filter(recorded);
  return {
    scenarios: list.length,
    recorded: rec.length,
    alike: rec.filter((n) => !differs[n]).length,
    miniflare: viaMiniflare.length,
    miniflareAlike: viaMiniflare.filter((n) => !scenarios[n].knownGap).length,
    celld: list.filter((n) => !scenarios[n].judge).length,
  };
}

/** The scenarios of each feature, in the page's order (features without one left out). */
function scenariosByFeature(): Map<string, string[]> {
  const byFeature = new Map<string, string[]>();
  for (const [feature] of FEATURES) byFeature.set(feature, []);
  for (const name of Object.keys(scenarios)) byFeature.get(featureOf(name))?.push(name);
  for (const [feature, list] of byFeature) if (!list.length) byFeature.delete(feature);
  return byFeature;
}

/**
 * The numbers the site's pages state (site/content/index.md, site/content/compatibility/index.md;
 * test/site-numbers.test.ts checks them): the corpus's counts, its known gaps, workerd's flags
 * and those CellB honours, and each feature's counts.
 */
export function matrixCounts(): ScenarioCounts & {
  knownGaps: string[];
  flags: number;
  flagsHonoured: number;
  features: Map<string, ScenarioCounts>;
} {
  const names = Object.keys(scenarios);
  const flags = parseCompatFlags();
  return {
    ...countsOf(names),
    knownGaps: names.filter((n) => scenarios[n].knownGap),
    flags: flags.length,
    flagsHonoured: flags.filter((f) => STATUS[f.enable]?.status === "honoured").length,
    features: new Map([...scenariosByFeature()].map(([f, list]) => [f, countsOf(list)])),
  };
}

/**
 * A feature's counts in words, as the site's table gives them in its "CellB vs workerd" column:
 * `43 of 44 alike; 1 of 1 alike through Miniflare`.
 */
export function verdictOf(c: ScenarioCounts): string {
  const parts: string[] = [];
  if (c.recorded) parts.push(`${c.alike} of ${c.recorded} alike`);
  if (c.miniflare) parts.push(`${c.miniflareAlike} of ${c.miniflare} alike through Miniflare`);
  if (c.celld)
    parts.push(
      `${c.celld} judged by celld 0.6.3, as workerd cannot run ${c.celld === 1 ? "it" : "them"}`,
    );
  return parts.join("; ");
}

export function renderMatrix(): string {
  const names = Object.keys(scenarios);
  const byFeature = scenariosByFeature();
  const all = countsOf(names);
  const lines: string[] = [
    "# Compatibility matrix: CellB and `workerd serve`",
    "",
    "<!-- GENERATED by conformance/workerd-matrix.ts: do not edit, run `npx tsx conformance/workerd-matrix.ts` -->",
    "",
    "Every scenario of the conformance corpus ([Conformance](conformance.md)), by feature: whether",
    "the real `workerd serve` records it (the `workerd` devDependency, from the project's own",
    "`wrangler.jsonc`), whether CellB gives the same answers (P73,",
    "`test/p73-workerd-serve-conformance.test.ts`), and whose recording judges CellB in Node and in",
    "Chromium (P09 and `e2e-browser/celld-projects.spec.ts`).",
    "",
    `**${all.alike} of ${all.recorded}** scenarios \`workerd serve\` records get the same answers from CellB.`,
    `${all.scenarios - all.recorded} more cannot be recorded by \`workerd serve\` (it refuses a field of their`,
    "`wrangler.jsonc`, such as `worker_loaders` or `services`, which only workerd's `config.capnp` has).",
    `Of those, ${all.miniflare} are recorded by the same workerd through Miniflare (\`golden-workerd/\`,`,
    "`conformance/record-workerd.ts`), which judges them, and",
    `${all.celld} ${all.celld === 1 ? "is" : "are"} still judged by celld 0.6.3's recording, as workerd cannot run ${all.celld === 1 ? "it" : "them"} at all.`,
    "",
    "## By feature",
    "",
    "| Feature | Scenarios | Recorded by workerd serve | Alike | Differ | Not recordable |",
    "|---|---|---|---|---|---|",
  ];
  for (const [feature, list] of byFeature) {
    const c = countsOf(list);
    lines.push(
      `| ${feature} | ${c.scenarios} | ${c.recorded} | ${c.alike} | ${c.recorded - c.alike} | ${c.scenarios - c.recorded} |`,
    );
  }
  lines.push(
    "",
    "## By scenario",
    "",
    "| Feature | Scenario | CellB vs workerd serve | Judged by (Node, Chromium) |",
    "|---|---|---|---|",
  );
  for (const [feature, list] of byFeature) {
    for (const name of list) {
      const s = scenarios[name];
      const vs = !recorded(name)
        ? `not recorded: ${notRecordedWhy(name)}`
        : differs[name]
          ? `differs: ${cell(differs[name])}`
          : "alike";
      const gap = s.browserGap
        ? `; Chromium: ${cell(s.browserGap)}`
        : s.bundleGap
          ? `; Chromium, bundled projects: ${cell(s.bundleGap)}`
          : s.cspGap
            ? `; Chromium without 'unsafe-eval': ${cell(s.cspGap)}`
            : "";
      lines.push(`| ${feature} | \`${name}\` | ${vs} | ${judgeOf(s)}${gap} |`);
    }
  }
  lines.push("", ...renderCompatFlags());
  return lines.join("\n");
}

/** The date a new project takes with the pinned workerd: its release's (1.20261217.1 → 2026-12-17). */
export function newProjectDate(release = readCapnpCopy().release): string {
  const m = /^\d+\.(\d{4})(\d{2})(\d{2})\./.exec(release);
  if (!m) throw new Error(`workerd release ${release}: no date`);
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/**
 * Whether a new project (no flags, `newProjectDate`) can tell CellB from workerd by the flag: a
 * `differs` flag CellB always behaves as on is seen while workerd has it off for such a project,
 * and the other way round.
 */
export function seenByNewProjects(status: FlagStatus, onForNew: boolean): boolean {
  if (status.status !== "differs") return false;
  if (status.as) return (status.as === "enabled") !== onForNew;
  return !!status.newProjects;
}

const STATUS_MEANING: Record<CompatStatus, string> = {
  honoured: "read by date and by flag, both ways, as workerd reads it",
  "as-enabled":
    "always as with the flag on, and no Worker can tell (the old behaviour is unreachable)",
  "as-disabled": "always as with the flag off, and no Worker can tell",
  "not-applicable":
    "the feature the flag gates is not in CellB (or nothing outside Cloudflare reads it)",
  differs: "a Worker can tell CellB from workerd",
};

/** The page's "Compatibility flags" section: workerd's flags and CellB's status for each. */
function renderCompatFlags(): string[] {
  const { release, path, blob } = readCapnpCopy();
  const flags = parseCompatFlags();
  const date = newProjectDate(release);
  const onForNew = compileCompatibilityFlags(
    date,
    [],
    flags.map((f) => ({ ...f, date: f.allDates ? "*" : f.date })),
  );
  const statusOf = (f: CompatFlag) => STATUS[f.enable] as FlagStatus;
  const by = new Map<CompatStatus, CompatFlag[]>();
  for (const f of flags) by.set(statusOf(f).status, [...(by.get(statusOf(f).status) ?? []), f]);
  const differing = by.get("differs") ?? [];
  const seen = differing.filter((f) => seenByNewProjects(statusOf(f), onForNew.has(f.enable)));
  const pkg = (file: string) => relative(resolve(here, ".."), file);
  const lines = [
    "## Compatibility flags",
    "",
    `workerd ${release} has **${flags.length}** compatibility flags (\`${path}\`, git blob`,
    `\`${blob.slice(0, 12)}\`, copied in \`${pkg(capnpFile)}\`), ${flags.filter((f) => f.experimental).length} of them experimental (workerd`,
    "takes those only with `--experimental`). CellB compiles a project's `compatibility_date` and",
    "`compatibility_flags` as workerd does (`src/project/compatibility-flags.ts`, its table",
    `\`${pkg(flagTableFile)}\` generated from the copy; \`test/p274-compat-flags.test.ts\` checks it`,
    "against `workerd serve`), refuses nothing it would take, and reports a flag it does not",
    "honour, and a flag named both ways (workerd refuses those). What it does with each flag is",
    "kept in `conformance/compat-flags.ts`:",
    "",
    "| CellB | Flags | Meaning |",
    "|---|---|---|",
  ];
  for (const status of Object.keys(STATUS_MEANING) as CompatStatus[])
    lines.push(`| ${status} | ${by.get(status)?.length ?? 0} | ${STATUS_MEANING[status]} |`);
  lines.push(
    "",
    `Of the ${differing.length} that differ, **${seen.length}** differ for a new project (no flags, the`,
    `release's date ${date}); the other ${differing.length - seen.length} only for an older date or a flag named in`,
    '`compatibility_flags`. "New project" below is whether the flag is on for such a project.',
    "",
    "| Flag | Off by | On from | Implied by | Experimental | New project | CellB | Notes |",
    "|---|---|---|---|---|---|---|---|",
  );
  for (const f of flags) {
    const s = statusOf(f);
    const on = f.allDates ? "every date" : (f.date ?? "");
    const implied = f.impliedBy
      .map((rule) => `${rule.flags.map((n) => `\`${n}\``).join(" or ")} from ${rule.date}`)
      .join("; ");
    const cellb =
      s.status === "differs"
        ? seenByNewProjects(s, onForNew.has(f.enable))
          ? "**differs** (new projects too)"
          : "differs (old dates, flags)"
        : s.status;
    const notes = [
      s.note,
      s.code?.length ? `Code: ${s.code.map((c) => `\`${c}\``).join(", ")}.` : "",
      s.issue ? `statewalker/cellb.dev#${s.issue}.` : "",
    ]
      .filter(Boolean)
      .join(" ");
    lines.push(
      `| \`${f.enable}\` | ${f.disable ? `\`${f.disable}\`` : ""} | ${on} | ${implied} | ${f.experimental ? "yes" : ""} | ${onForNew.has(f.enable) ? "on" : "off"} | ${cellb} | ${cell(notes)} |`,
    );
  }
  lines.push("");
  return lines;
}

export const matrixFile = resolve(here, "../docs/workerd-matrix.md");

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  writeFileSync(flagTableFile, renderFlagTableModule());
  console.log(`wrote ${flagTableFile}`);
  writeFileSync(matrixFile, renderMatrix());
  console.log(`wrote ${matrixFile}`);
}
