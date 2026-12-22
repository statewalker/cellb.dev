// Precompiles the conformance projects into what the site's conformance pages load
// (lib/conformance-pages.ts copies them into the build), all under .cache/examples/ (gitignored):
//
//   examples.json          one entry per scenario: its sources, requests and the responses celld
//                          (or workerd) recorded
//   built/<project>/       the project as `cellb build` writes it (buildProject): wrangler.json,
//                          worker.js, assets/ and cellb.json, which the pages load with the
//                          browser's loadProject; built from a copy at the corpus's asset time
//   vendor/sqlite-vec/     SQLite WASM with sqlite-vec, for the `vectordb` example
//
// Run with tsx (`pnpm --filter @statewalker/cellb-docs examples`), which reads cellb's TypeScript
// sources as the conformance tests do; lib/conformance-pages.ts runs it when examples.json is
// missing. Its outputs are generated: remove .cache/examples/ to rebuild them.
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setFixedTimes } from "../../packages/cellb/conformance/asset-times.ts";
import {
  goldenDir,
  type Scenario,
  type Step,
  scenarios,
} from "../../packages/cellb/conformance/scenarios.ts";
import { differs as workerdServeDiffers } from "../../packages/cellb/conformance/workerd-serve-differs.ts";
import { buildProject } from "../../packages/cellb/src/project/build.ts";

const SITE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(SITE, ".cache/examples");
const CONFORMANCE = resolve(SITE, "../packages/cellb/conformance");
const CELLD_EXAMPLES = "https://github.com/denoland/celld/tree/v0.6.3/examples";
const REPO_TREE = "https://github.com/statewalker/cellb.dev/tree/HEAD";

type Origin = "celld" | "cellb" | "workerd";

/** What each of celld's examples shows, in a line (celld's examples have no header comment). */
const CELLD_ABOUT: Record<string, string> = {
  hello: "The smallest Worker: one fetch handler that answers with the request URL.",
  webapi:
    "The Web APIs a Worker has without imports: URL, URLSearchParams, TextEncoder, btoa and atob, Headers.",
  counter: "A Durable Object per name, keeping a counter in its storage.",
  kv: "A KV namespace behind GET, PUT and DELETE on /KEY.",
  d1: "A D1 database: a guestbook whose table is created on the first request.",
  rpc: "Calling a Durable Object's methods over RPC instead of fetch.",
  router: "A Worker that routes each path to its own Durable Object.",
  body: "A Durable Object that reads request bodies: it sums the numbers sent as JSON and reports the length of other bodies.",
  async: "A Durable Object that waits 100 ms before each read and write of its counter.",
  alarm:
    "A Durable Object alarm: /arm sets it two seconds ahead, and the object counts how often it fired.",
  wsecho:
    "A Durable Object that accepts WebSockets (hibernation API) and echoes each message with a running count.",
  queues:
    "A queue producer and consumer: one job is processed, the other is retried until it lands in the dead-letter queue.",
  "dynamic-worker-tails":
    "A Worker Loader binding that loads code at run time, with a Tail Worker that sees its logs.",
  workflow: "A Workflow whose one step fetches a URL and counts its bytes and lines.",
  vectordb: "Nearest-colour search with sqlite-vec, in a Durable Object's SQLite.",
  wsclient: "A Durable Object that opens an outgoing WebSocket and stores the first message.",
  cron: "A cron trigger that runs once a minute and logs its scheduled time.",
  r2: "An R2 bucket behind GET, PUT and DELETE on /KEY.",
  facets:
    "Durable Object facets: a supervisor object runs a child object, with storage of its own, from code loaded at run time.",
  "static-assets":
    "A project with static assets only, no Worker code, with _headers and _redirects files.",
};

/** What each of CellB's probe projects without a header comment shows (assets only, no Worker). */
const PROBE_ABOUT: Record<string, string> = {
  "assets-force":
    'Static assets only, no Worker code, with html_handling "force-trailing-slash" (HTML pages answer at paths ending in "/", other spellings redirect there) and not_found_handling "404-page".',
  "assets-drop":
    'Static assets only, no Worker code, with html_handling "drop-trailing-slash" (HTML pages answer at paths without a trailing "/", other spellings redirect there) and not_found_handling "404-page".',
};

/** A line from the project's wrangler assets config, for a probe with neither comment nor entry. */
function assetsAbout(files: { path: string; text: string }[]): string {
  const config = files.find((f) => /^wrangler\.jsonc?$/.test(f.path))?.text ?? "";
  const handling = (key: string) => new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`).exec(config)?.[1];
  if (!/"assets"\s*:/.test(config)) return "";
  const settings = ["html_handling", "not_found_handling"]
    .map((k) => handling(k) && `${k} "${handling(k)}"`)
    .filter(Boolean);
  return `A project with static assets${settings.length ? `, ${settings.join(" and ")}` : ""}.`;
}

/** The product's name in prose is "CellB" (package names and paths keep "cellb"). */
const prose = (text: string | undefined) =>
  text?.replace(/(?<![\w@/.-])cellb(?![\w/.-]| build)/g, "CellB");

const isText = (p: string) => /\.(m?[jt]s|jsonc?|html?|css|txt|md|svg|xml)$/i.test(p);

function listFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listFiles(p, base));
    else out.push(relative(base, p).split("\\").join("/"));
  }
  return out;
}

/** The project's directory and where it comes from (the same lookup as conformance/projects.ts). */
function locate(project: string): { dir: string; origin: Origin } {
  for (const [sub, origin] of [
    ["projects", "cellb"],
    ["workerd-tests", "workerd"],
  ] as const)
    if (existsSync(join(CONFORMANCE, sub, project)))
      return { dir: join(CONFORMANCE, sub, project), origin };
  return { dir: join(CONFORMANCE, "celld-examples", project), origin: "celld" };
}

/** The leading `//` comment of a file, as one paragraph. */
function headerComment(text: string): string {
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^\/\/ ?(.*)$/.exec(line);
    if (!m) break;
    lines.push(m[1]);
  }
  return lines.join(" ").replace(/\s+/g, " ").trim();
}

function describeStep(step: Step): string {
  if ("restart" in step) return "restart the runtime on the same storage";
  if ("waitMs" in step) return `wait ${step.waitMs / 1000} s`;
  if ("ws" in step)
    return `WebSocket ${step.ws}: send ${step.send.map((m) => JSON.stringify(m)).join(", ")}, receive ${step.receive}`;
  const body = step.body
    ? ` ${step.body.length > 60 ? `${step.body.slice(0, 57)}…` : step.body}`
    : "";
  return `${step.method ?? "GET"} ${step.path}${body}`;
}

/** How long a run takes at least: its waits, plus the time it lets logs settle. */
const runSeconds = (s: Scenario) =>
  Math.round(
    (s.steps.reduce((n, st) => n + ("waitMs" in st ? st.waitMs : 0), 0) +
      (s.logs ? (s.settleMs ?? 1500) : 0)) /
      1000,
  );

// sqlite-vec's SQLite WASM finds its .wasm next to its own module, which a bundle moves: the
// worker imports it unbundled from /vendor/sqlite-vec/ (the `vectordb` example).
const vec = join(SITE, "node_modules/sqlite-vec-wasm-demo");
mkdirSync(join(OUT, "vendor/sqlite-vec"), { recursive: true });
for (const f of ["sqlite3.mjs", "sqlite3.wasm"])
  copyFileSync(join(vec, f), join(OUT, "vendor/sqlite-vec", f));

const bundles = new Map<string, Promise<void>>();
for (const sub of ["built", "sources"]) rmSync(join(OUT, sub), { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

/**
 * Builds a project as `workerd serve` recorded it: from a copy whose files all have the corpus's
 * one modification time (conformance/asset-times.ts; record-workerd-serve.ts gives its copy the
 * same), so that `cellb build` records that time for each asset and CellB's ETags in a tab are
 * the recording's. The copy's path is fixed: the bundles are the same from one build to the next.
 */
async function writeBundle(project: string, dir: string) {
  const copy = join(OUT, "sources", project);
  cpSync(dir, copy, { recursive: true });
  setFixedTimes(copy);
  await buildProject(copy, join(OUT, "built", project));
  rmSync(copy, { recursive: true, force: true });
}

const entries = [];
for (const [name, s] of Object.entries(scenarios)) {
  const project = s.project ?? name;
  const { dir, origin } = locate(project);
  if (!bundles.has(project)) bundles.set(project, writeBundle(project, dir));
  const files = listFiles(dir)
    .filter((p) => isText(p) && !p.endsWith("README.md"))
    .map((path) => ({ path, text: readFileSync(join(dir, path), "utf8") }));
  const main = files.find((f) => f.path === "index.js") ?? files[0];
  // workerd's tests: the generated index.js runs the vendored test file, whose header names it.
  const vendored = files.find((f) => f.text.startsWith("// VENDORED from cloudflare/workerd@"));
  const upstream = vendored && /cloudflare\/workerd@(\w+) (\S+)/.exec(vendored.text);
  const golden = JSON.parse(
    readFileSync(join(CONFORMANCE, goldenDir(name), `${name}.json`), "utf8"),
  );
  entries.push({
    name,
    project,
    origin,
    about: prose(
      origin === "celld"
        ? (CELLD_ABOUT[project] ?? "")
        : origin === "workerd"
          ? `workerd's own test file ${upstream?.[2].split("/").pop()}, run by a small Worker that calls each of its tests and answers with their results.`
          : headerComment(main?.text ?? "") || PROBE_ABOUT[project] || assetsAbout(files),
    ),
    source:
      origin === "celld"
        ? `${CELLD_EXAMPLES}/${project}`
        : `${REPO_TREE}/packages/cellb/conformance/${origin === "cellb" ? "projects" : "workerd-tests"}/${project}`,
    upstream: upstream
      ? `https://github.com/cloudflare/workerd/blob/${upstream[1]}/${upstream[2]}`
      : undefined,
    files,
    steps: s.steps.map(describeStep),
    seconds: runSeconds(s),
    logs: !!s.logs,
    needsServer: !!s.wsServer,
    // Judged by a workerd recording: through Miniflare (golden-workerd) or `workerd serve`.
    judge: s.judge ? "workerd" : "celld",
    // The example pages run in a tab: a browser-only gap is a known difference there.
    // So is one under the site's Content Security Policy, which allows no 'unsafe-eval'.
    knownGap: prose(
      s.knownGap ??
        ((s.browserGap ?? s.bundleGap ?? s.cspGap)
          ? `in a browser, ${s.browserGap ?? s.bundleGap ?? s.cspGap}`
          : undefined),
    ),
    // Why celld judges it: workerd cannot run the project.
    celldOnly: prose(s.celldOnly),
    // Recorded on the real `workerd serve` too (P73): whether CellB answers as it did there.
    workerdServe: existsSync(join(CONFORMANCE, "golden-workerd-serve", `${name}.json`))
      ? workerdServeDiffers[name]
        ? { agrees: false, why: prose(workerdServeDiffers[name]) }
        : { agrees: true }
      : undefined,
    recorded: golden,
  });
}
await Promise.all(bundles.values());
rmSync(join(OUT, "sources"), { recursive: true, force: true });
writeFileSync(join(OUT, "examples.json"), JSON.stringify(entries, null, 1));
console.log(`examples: ${entries.length} scenarios, ${bundles.size} projects bundled`);
