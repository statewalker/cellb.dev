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
import { join, resolve } from "node:path";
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
  ["Durable Object facets", (n) => n.startsWith("facets")],
  [
    "Dynamic Workers (Worker Loader)",
    (n) =>
      n.startsWith("wd-worker-loader") ||
      n.startsWith("isolation-api") ||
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
  ["Node.js compatibility", (n) => n === "node-compat" || n === "wd-als"],
  ["Vectorize-style search", (n) => n === "vectordb"],
  [
    "Durable Objects / cells",
    (n) =>
      ["counter", "async", "do-ids", "storage-details", "runtime-api"].includes(n) ||
      n.startsWith("do-cross-request-promises") ||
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

export function renderMatrix(): string {
  const names = Object.keys(scenarios);
  const byFeature = new Map<string, string[]>();
  for (const [feature] of FEATURES) byFeature.set(feature, []);
  for (const name of names) byFeature.get(featureOf(name))?.push(name);

  const rec = names.filter(recorded);
  const alike = rec.filter((n) => !differs[n]);
  const miniflare = names.filter((n) => !recorded(n) && scenarios[n].judge === "workerd");
  const celld = names.filter((n) => !scenarios[n].judge);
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
    `**${alike.length} of ${rec.length}** scenarios \`workerd serve\` records get the same answers from CellB.`,
    `${names.length - rec.length} more cannot be recorded by \`workerd serve\` (it refuses a field of their`,
    "`wrangler.jsonc`, such as `worker_loaders` or `services`, which only workerd's `config.capnp` has).",
    `Of those, ${miniflare.length} are recorded by the same workerd through Miniflare (\`golden-workerd/\`,`,
    "`conformance/record-workerd.ts`), which judges them, and",
    `${celld.length} ${celld.length === 1 ? "is" : "are"} still judged by celld 0.6.3's recording, as workerd cannot run ${celld.length === 1 ? "it" : "them"} at all.`,
    "",
    "## By feature",
    "",
    "| Feature | Scenarios | Recorded by workerd serve | Alike | Differ | Not recordable |",
    "|---|---|---|---|---|---|",
  ];
  for (const [feature, list] of byFeature) {
    if (!list.length) continue;
    const r = list.filter(recorded);
    const a = r.filter((n) => !differs[n]);
    lines.push(
      `| ${feature} | ${list.length} | ${r.length} | ${a.length} | ${r.length - a.length} | ${list.length - r.length} |`,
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
      const gap = s.browserGap ? `; Chromium: ${cell(s.browserGap)}` : "";
      lines.push(`| ${feature} | \`${name}\` | ${vs} | ${judgeOf(s)}${gap} |`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

export const matrixFile = resolve(here, "../docs/workerd-matrix.md");

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  writeFileSync(matrixFile, renderMatrix());
  console.log(`wrote ${matrixFile}`);
}
