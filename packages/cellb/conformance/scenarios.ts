import { formatConsoleArgs } from "./console-format.js";
import wdProjects from "./workerd-tests/projects.json" with { type: "json" };

/**
 * Request scripts for the conformance corpus: celld's examples (conformance/celld-examples), our
 * projects (conformance/projects) and workerd's own tests (conformance/workerd-tests). The same
 * script runs against the scenario's judge (`judge`) and against cellb; transcripts must match.
 * Steps run sequentially. Fields named in `mask` (anywhere in JSON bodies) are replaced by
 * their type, because they hold times or generated ids that differ between runs.
 */
export type Step =
  | {
      method?: string;
      path: string;
      body?: string;
      headers?: Record<string, string>;
      ifNoneMatchPrevious?: boolean;
    }
  | { waitMs: number }
  | { ws: string; send: string[]; receive: number }
  /**
   * Stops the runtime and starts it again on the same storage, as a process that restarts
   * (`Target.restart`); the next requests reach the new one.
   */
  | { restart: true };

export interface Scenario {
  steps: Step[];
  mask?: string[];
  /**
   * Compare what user code logs: workerd's stdout (record-workerd-serve.ts, record-workerd.ts),
   * celld's `cell_console:` lines of `celld dev --logs`.
   */
  logs?: boolean;
  /** Regex → replacement applied to each log line (volatile values). */
  logMask?: [string, string][];
  /** Time to wait after the last step before collecting logs (default 1500 ms). */
  settleMs?: number;
  /** Start a reference WebSocket server; `{wsserver}` in paths becomes its ws:// origin. */
  wsServer?: boolean;
  /** Response headers to record (lower case), besides content-type. */
  headers?: string[];
  /** Record each response's status text: the reason phrase of the status line. */
  statusText?: boolean;
  /** Regex → replacement applied to every response text before parsing (e.g. stack frames). */
  textMask?: [string, string][];
  /** Project directory name when it differs from the scenario name. */
  project?: string;
  /** A recorded behaviour of its judge cellb does not reproduce yet (tests expect a mismatch). */
  knownGap?: string;
  /**
   * A difference in browsers only (docs/gaps.md): the browser suites expect this scenario to
   * fail there (it turns red if it starts to pass); Node is judged as usual.
   */
  browserGap?: string;
  /**
   * A difference on in-browser sites only (`createProjectSite`, e2e-browser/site-projects.spec.ts):
   * expected to fail there, as `browserGap` everywhere in browsers.
   */
  siteGap?: string;
  /**
   * A difference only where a Worker Loader's code is loaded from Blob URLs, as for a bundled
   * project in a browser (e2e-browser/celld-projects.spec.ts, the site's example pages): expected
   * to fail there. A site serves loaded code through its module server, which gives it workerd's
   * globals, so site-projects.spec.ts judges it as usual.
   */
  bundleGap?: string;
  /**
   * A difference only where the realm a Worker Loader's code runs in has a Content Security
   * Policy without 'unsafe-eval', as cellb.dev's example pages (the site kit's policy): CommonJS
   * runs there in strict mode (docs/gaps.md). Expected to fail there and in
   * e2e-browser/celld-projects.spec.ts's run under that policy; judged as usual elsewhere.
   */
  cspGap?: string;
  /**
   * Whose recording cellb must match: the real `workerd serve`'s (`golden-workerd-serve/`,
   * record-workerd-serve.ts), or, for a project `workerd serve` cannot run (Worker Loaders,
   * service bindings), workerd's through Miniflare (`golden-workerd/`, record-workerd.ts). Without
   * one, celld 0.6.3's (`golden/`), kept only where workerd cannot run the project: `celldOnly`
   * says why.
   */
  judge?: "workerd" | "workerd-serve";
  /** Why no workerd recording can judge the scenario, so celld's still does. */
  celldOnly?: string;
  /**
   * Why its answers hold what only workerd's storage format gives (ids, say): it never runs in
   * celld's format, which every other workerd-judged scenario runs in too (`storageFormatOf`).
   */
  workerdFormatOnly?: string;
  /** Keep each distinct log line once (periodic events whose count depends on timing). */
  uniqueLogs?: boolean;
  /**
   * Record what the host printed about the project's config before it served (workerd serve's
   * stderr up to `Listening on`: its services' warnings), as a last `HOST LOG` exchange.
   */
  hostLog?: boolean;
}

/** The recordings a scenario is compared with: workerd's (`judge`), else celld's. */
export const goldenDir = (name: string) =>
  scenarios[name].judge === "workerd"
    ? "golden-workerd"
    : scenarios[name].judge === "workerd-serve"
      ? "golden-workerd-serve"
      : "golden";

/**
 * The storage format a scenario runs in: celld's where celld's recording judges it (celld's ids
 * and tables), workerd's where only that format gives the recorded answers
 * (`workerdFormatOnly`), else none named: the run's default, workerd's, or celld's under
 * `CELLB_STORAGE_FORMAT=celld`, whose data must answer as workerd does (statewalker/cellb.dev#274).
 */
export function storageFormatOf(name: string): "celld" | "workerd" | undefined {
  const s = scenarios[name];
  return !s.judge ? "celld" : s.workerdFormatOnly ? "workerd" : undefined;
}

/**
 * Formats console arguments as workerd prints them (Node's util.format, console-format.ts), the
 * way the recordings hold them.
 */
export function formatLog(args: unknown[]): string {
  return formatConsoleArgs(args);
}

/**
 * Splits log entries into lines (workerd prints a long object over several), masks them, then
 * sorts them (no runtime orders the lines of separate events).
 */
export function normalizeLogs(lines: string[], s: Scenario): string[] {
  return lines
    .flatMap((l) => l.split("\n"))
    .filter((l) => l !== "")
    .map((l) =>
      (s.logMask ?? []).reduce((acc, [re, by]) => acc.replace(new RegExp(re, "g"), by), l),
    )
    .filter((l, i, all) => !s.uniqueLogs || all.indexOf(l) === i)
    .sort();
}

const json = { "content-type": "application/json" };

// statewalker/cellb.dev#339 on in-browser sites (docs/gaps.md).
const SITE_WITH_RESOLVERS =
  "Promise.withResolvers() on a site is the realm's: a site's modules get Workers globals by name, and it is a member of Promise (statewalker/cellb.dev#339)";

/** Why a `no_bundle` project differs in browsers (docs/gaps.md). */
const NO_BUNDLE_IN_BROWSERS =
  "A browser bundle, a site and a `cellb build` folder bundle a `no_bundle` project's `main` into one module, as without `no_bundle`: every module sees that module's `import.meta`, and `import()` and `require()` find none of the other files of its folder (docs/gaps.md)";

const SITE_GLOBAL_OBJECT =
  "a site's modules get Workers globals by their bare names: `globalThis.navigator` is the realm's there (statewalker/cellb.dev#274)";

const BROWSER_NO_GET_BUILTIN_MODULE =
  "In a browser, nodejs_compat's `process` has no `getBuiltinModule()` (docs/gaps.md)";
const BROWSER_NO_NODE_TIMERS =
  "In a browser, nodejs_compat_v2 code has no `setImmediate` or `clearImmediate` global, and its `node:timers` is not workerd's: a bundle's throws when used, a site's is a browser polyfill (docs/gaps.md)";

// The routes of conformance/projects/dispatch-exceptions{,-early}: one kind of event target each.
const DISPATCH_EXCEPTION_ROUTES = [
  "/target",
  "/global",
  "/abort",
  "/timeout",
  "/pair-message",
  "/pair-close",
  "/port",
  "/async",
  "/report",
  "/microtask",
  "/timer",
];

// The steps of conformance/projects/als-snapshot{,-early}: functions bound in one request (a
// stateless one, a Durable Object's) or at the top level, called in it, in another, in another
// object.
const ALS_SNAPSHOT_STEPS = [
  "/make",
  "/late",
  "/use",
  "/top",
  "/do/make?id=a",
  "/do/use?id=a&from=a",
  "/do/use?id=b&from=a",
  "/do/use?id=a&from=stateless",
  "/use-object?id=a",
].map((path) => ({ path }));

export const scenarios: Record<string, Scenario> = {
  hello: { steps: [{ path: "/" }, { path: "/a/b?x=1" }], judge: "workerd-serve" },
  webapi: { steps: [{ path: "/p/q?foo=bar&x=1" }], judge: "workerd-serve" },
  counter: {
    steps: [
      { path: "/increment?name=alpha" },
      { path: "/increment?name=alpha" },
      { path: "/increment?name=beta" },
      { path: "/?name=alpha" },
    ],
    judge: "workerd-serve",
  },
  kv: {
    steps: [
      { path: "/greeting" },
      { method: "PUT", path: "/greeting", body: "hello" },
      { path: "/greeting" },
      { method: "PUT", path: "/greeting", body: "hello again ✓" },
      { path: "/greeting" },
      { method: "DELETE", path: "/greeting" },
      { path: "/greeting" },
      { path: "/" },
    ],
    judge: "workerd-serve",
  },
  d1: {
    steps: [
      { path: "/count" },
      {
        method: "POST",
        path: "/",
        body: JSON.stringify({ name: "ada", message: "hi" }),
        headers: json,
      },
      {
        method: "POST",
        path: "/",
        body: JSON.stringify({ name: "alan", message: "hello" }),
        headers: json,
      },
      { path: "/count" },
      { path: "/" },
    ],
    mask: ["at"],
    // workerd serve's D1 (d1-api.ts) splits exec() on newlines: the multi-line schema fails.
    judge: "workerd-serve",
  },
  rpc: {
    steps: [
      { path: "/" },
      { method: "POST", path: "/" },
      { method: "POST", path: "/" },
      { path: "/" },
    ],
    judge: "workerd-serve",
  },
  router: {
    steps: [{ path: "/a" }, { path: "/a" }, { path: "/b" }, { path: "/" }],
    judge: "workerd-serve",
  },
  body: {
    steps: [
      { method: "POST", path: "/x", body: JSON.stringify({ n: 2, tag: "two" }), headers: json },
      { method: "PUT", path: "/x", body: JSON.stringify({ n: 3 }), headers: json },
      { method: "DELETE", path: "/x", body: "abcdef" },
      { path: "/y" },
    ],
    judge: "workerd-serve",
  },
  async: { steps: [{ path: "/" }, { path: "/" }, { path: "/" }], judge: "workerd-serve" },
  alarm: {
    steps: [{ path: "/" }, { path: "/arm" }, { path: "/" }, { waitMs: 3500 }, { path: "/" }],
    mask: ["at", "pendingAlarm"],
    judge: "workerd-serve",
  },
  wsecho: {
    steps: [
      { path: "/" },
      { ws: "/", send: ["one", "two"], receive: 2 },
      { ws: "/", send: ["three"], receive: 1 },
    ],
    judge: "workerd-serve",
  },
  queues: {
    steps: [{ path: "/job-1" }, { path: "/job-2/fail" }],
    mask: ["createdAt"],
    logs: true,
    settleMs: 25_000,
    logMask: [["createdAt: '[^']+'", "createdAt: '<date>'"]],
    judge: "workerd-serve",
  },
  "dynamic-worker-tails": {
    steps: [{ path: "/" }, { path: "/again" }],
    logs: true,
    judge: "workerd",
  },
  // workerd serve refuses a fetch to a private address (the reference server), so the step's
  // fetch fails on every runtime the same way: a host that does not resolve. The instance then
  // waits for the step's first retry (10 s by default).
  workflow: {
    steps: [
      { path: "/create?url=http://unresolved.invalid/text/3" },
      { waitMs: 3000 },
      { path: "/status?id={prev.id}" },
    ],
    mask: ["id"],
    judge: "workerd-serve",
  },
  vectordb: {
    celldOnly:
      "its Durable Object's SQL uses sqlite-vec's `vec0` tables, which celld loads under its `sqlite_vec` flag; workerd has neither the extension nor the flag",
    steps: [
      { path: "/255,0,0" },
      { method: "PUT", path: "/red", body: "[255,0,0]" },
      { method: "PUT", path: "/navy", body: "[0,0,128]" },
      { method: "PUT", path: "/light%20green", body: "[144,238,144]" },
      { path: "/250,10,5" },
      { path: "/10,10,120" },
      { path: "/150,230,150" },
      { path: "/300,0,0" },
    ],
  },
  wsclient: {
    steps: [
      { path: "/" },
      { path: "/connect?url={wsserver}/room/c1" },
      { waitMs: 1500 },
      { path: "/" },
    ],
    wsServer: true,
    // workerd serve's internet service refuses 127.0.0.1 (the reference server), as CellB's
    // does by default: the socket never opens and nothing is stored. celld connects.
    judge: "workerd-serve",
  },
  cron: {
    steps: [{ path: "/" }, { waitMs: 65_000 }],
    logs: true,
    uniqueLogs: true,
    logMask: [["cron \\d+", "cron <scheduledTime>"]],
    judge: "workerd-serve",
  },
  r2: {
    steps: [
      { path: "/notes.txt" },
      {
        method: "PUT",
        path: "/notes.txt",
        body: "hello r2",
        headers: { "content-type": "text/plain" },
      },
      { path: "/notes.txt" },
      { method: "DELETE", path: "/notes.txt" },
      { path: "/notes.txt" },
    ],
    judge: "workerd-serve",
  },
  facets: { steps: [{ path: "/" }, { path: "/" }], judge: "workerd" },
  // conformance/projects (ours): API coverage beyond celld's examples.
  "queues-api": {
    judge: "workerd-serve",
    steps: [{ path: "/errors" }, { path: "/send" }, { waitMs: 8000 }, { path: "/log" }],
  },
  "static-assets": {
    steps: [
      { path: "/" },
      { path: "/home" },
      { path: "/index.html" },
      { path: "/nope" },
      { method: "HEAD", path: "/" },
    ],
    headers: ["x-served-by", "location", "cache-control", "content-length", "etag"],
    judge: "workerd-serve",
  },
  "assets-api": {
    steps: [
      { path: "/" },
      { path: "/", ifNoneMatchPrevious: true },
      { path: "/about" },
      { path: "/about.html" },
      { path: "/about/" },
      { path: "/docs" },
      { path: "/docs/" },
      { path: "/style.css" },
      { path: "/data.unknownext", headers: { range: "bytes=2-5" } },
      { path: "/data.unknownext", headers: { range: "bytes=50-60" } },
      { path: "/old-about" },
      { path: "/temp" },
      { path: "/alias" },
      { path: "/blog/x" },
      { path: "/api/items" },
      { path: "/via-binding" },
      { path: "/missing", headers: { accept: "text/html" } },
      { path: "/missing.json" },
      { method: "POST", path: "/about" },
    ],
    headers: [
      "x-served-by",
      "x-docs",
      "location",
      "cache-control",
      "content-length",
      "content-range",
      "etag",
    ],
    judge: "workerd-serve",
  },
  "workflow-api": {
    steps: [
      { path: "/create?id=s1&kind=steps" },
      { path: "/create?id=e1&kind=event" },
      { path: "/create?id=r1&kind=retry" },
      { path: "/create?id=r2&kind=retry2" },
      { path: "/create?id=f1&kind=fail" },
      { path: "/create?id=l1&kind=long" },
      { waitMs: 300 },
      // (no mid-sleep check of s1: timing-dependent on a loaded machine; l1 covers "waiting")

      { path: "/status?id=e1" },
      { path: "/status?id=l1" },
      { path: "/event?id=e1" },
      { path: "/terminate?id=l1" },
      { waitMs: 3000 },
      { path: "/status?id=s1" },
      { path: "/status?id=e1" },
      { path: "/status?id=r1" },
      { path: "/status?id=r2" },
      { path: "/status?id=f1" },
      { path: "/status?id=l1" },
      { path: "/delete?id=s1" },
      { path: "/create?id=d1&kind=long" },
      { path: "/create?id=d2&kind=long" },
      { path: "/delete-batch?ids=d1,d2" },
      { path: "/construct" },
    ],
    judge: "workerd-serve",
  },
  // workerd's engine beyond workflow-api: backoff, durations, timeouts, NonRetryableError,
  // rollbacks, `sensitive`, stream results and subscribe().
  "workflow-engine": {
    steps: [
      ...[
        "backoff",
        "linear",
        "durations",
        "timeout",
        "fatal",
        "rollback",
        "terminate-rollback",
        "sensitive",
        "stream",
      ].map((k) => ({ path: `/create?id=${k}&kind=${k}` })),
      { waitMs: 5000 },
      ...[
        "backoff",
        "linear",
        "durations",
        "timeout",
        "fatal",
        "rollback",
        "sensitive",
        "stream",
      ].map((k) => ({ path: `/status?id=${k}` })),
      { path: "/terminate?id=terminate-rollback&rollback=1" },
      ...[
        "backoff",
        "linear",
        "timeout",
        "fatal",
        "rollback",
        "terminate-rollback",
        "sensitive",
        "stream",
      ].map((k) => ({ path: `/events?id=${k}` })),
      { path: "/events?id=backoff&filter=attempt_errored,workflow_errored" },
      { path: "/events?id=rollback&cursor=15&filter=rollback_step_completed" },
      { path: "/subscribe-errors?id=backoff" },
    ],
    judge: "workerd-serve",
  },
  // An instance sleeping in the middle of its run when the runtime stops: started again on the
  // same storage, its alarm wakes it, and the step it completed is not run again.
  "workflow-restart": {
    project: "workflow-engine",
    steps: [
      { path: "/create?id=r&kind=restart" },
      { waitMs: 500 },
      { restart: true },
      { waitMs: 4000 },
      { path: "/status?id=r" },
      { path: "/events?id=r" },
    ],
    judge: "workerd-serve",
  },
  "facets-api": {
    steps: [
      "a",
      "a",
      "a-fetch",
      "b",
      "abort-a",
      "a",
      "delete-b",
      "b",
      "local",
      "calc",
      "greet",
    ].map((op) => ({
      path: `/${op}`,
    })),
    judge: "workerd",
  },
  "runtime-api": {
    steps: [
      { path: "/cache" },
      { path: "/self" },
      { path: "/math" },
      { path: "/kv" },
      { path: "/load" },
      { ws: "/room?name=ada", send: ["one", "two"], receive: 2 },
    ],
    judge: "workerd",
  },
  "r2-advanced": {
    steps: [{ path: "/conditional" }, { path: "/multipart" }],
    judge: "workerd-serve",
  },
  "html-rewriter": { steps: [{ path: "/" }], judge: "workerd-serve" },
  "html-rewriter-async": {
    project: "html-rewriter",
    steps: [{ path: "/async" }],
    judge: "workerd-serve",
  },
  "node-compat": { steps: [{ path: "/" }], judge: "workerd-serve" },
  // workerd's compatibility flags by date and by flag (statewalker/cellb.dev#274): nodejs_compat
  // and what it implies, nodejs_als, the navigator, WebSocketPair's binaryType, deleteAll()'s alarm.
  "compat-dated": {
    steps: ["/navigator", "/pair", "/alarm", "/node", "/als"].map((path) => ({ path })),
    judge: "workerd-serve",
  },
  "compat-dated-off": {
    steps: ["/navigator", "/pair", "/alarm"].map((path) => ({ path })),
    judge: "workerd-serve",
  },
  "compat-early": {
    steps: ["/navigator", "/pair", "/alarm"].map((path) => ({ path })),
    judge: "workerd-serve",
  },
  "compat-early-on": {
    steps: ["/navigator", "/pair", "/alarm", "/als"].map((path) => ({ path })),
    judge: "workerd-serve",
  },
  // spec_compliant_dispatch_exceptions either side of its date (statewalker/cellb.dev#274): a
  // listener's exception reported and the dispatch going on, or ending it and propagating.
  "dispatch-exceptions": {
    steps: DISPATCH_EXCEPTION_ROUTES.map((path) => ({ path })),
    judge: "workerd-serve",
  },
  "dispatch-exceptions-early": {
    steps: DISPATCH_EXCEPTION_ROUTES.map((path) => ({ path })),
    judge: "workerd-serve",
  },
  // The `on<type>` property any event target has, as workerd calls it, and the standard
  // attributes in their place among the listeners (statewalker/cellb.dev#598).
  "dispatch-handlers": {
    steps: ["/order", "/values", "/errors", "/global", "/attributes"].map((path) => ({ path })),
    judge: "workerd-serve",
  },
  "dispatch-handlers-onerror": {
    project: "dispatch-handlers",
    steps: [{ path: "/onerror" }],
    judge: "workerd-serve",
    browserGap:
      "In a browser, the global's `onerror` is the browser's own event handler attribute, which HTML calls with five arguments (message, filename, line, column, error) for an `error` event at a global, where workerd passes the event alone (docs/gaps.md)",
  },
  // bind_asynclocalstorage_snapshot_to_request either side of its date (statewalker/cellb.dev#274):
  // a function AsyncLocalStorage binds in one request throws in another, or runs anywhere.
  "als-snapshot": { steps: ALS_SNAPSHOT_STEPS, judge: "workerd-serve" },
  "als-snapshot-early": { steps: ALS_SNAPSHOT_STEPS, judge: "workerd-serve" },
  // An AsyncLocalStorage's `enterWith()` and `disable()` throw, its `exit()` is `run(undefined)`:
  // workerd's, under nodejs_compat and under `nodejs_als` alone (statewalker/cellb.dev#596).
  "als-methods": { project: "als-snapshot", steps: [{ path: "/methods" }], judge: "workerd-serve" },
  // …and `process.getBuiltinModule("node:async_hooks")` is the module imported, its classes too.
  "als-builtin-module": {
    project: "als-snapshot",
    steps: [{ path: "/builtin" }],
    judge: "workerd-serve",
    browserGap: BROWSER_NO_GET_BUILTIN_MODULE,
  },
  "als-methods-early": {
    project: "als-snapshot-early",
    steps: [{ path: "/methods" }],
    judge: "workerd-serve",
  },
  // An AsyncResource made in a request inside any run(), `run(undefined)` and exit() too, is bound
  // to it; one made outside every run is not (workerd's async frame, statewalker/cellb.dev#597).
  "als-resources": {
    project: "als-snapshot",
    steps: [{ path: "/resources/make" }, { path: "/resources/use" }],
    judge: "workerd-serve",
  },
  "als-resources-early": {
    project: "als-snapshot-early",
    steps: [{ path: "/resources/make" }, { path: "/resources/use" }],
    judge: "workerd-serve",
  },
  // Code a Worker Loader loads gets the Node.js modules of its own flags: node:async_hooks under
  // `nodejs_als` alone, every one under `nodejs_compat` (statewalker/cellb.dev#595).
  "loader-node-modules": {
    project: "loader-flags",
    steps: [{ path: "/als" }, { path: "/node-compat" }],
    judge: "workerd",
  },
  // …and its own spec_compliant_dispatch_exceptions and bind_asynclocalstorage_snapshot_to_request:
  // its listeners' exceptions at its own global, by its date and flags, each call a request of
  // its own (statewalker/cellb.dev#600).
  "loader-own-flags": {
    project: "loader-flags",
    steps: [
      { path: "/dispatch-report" },
      { path: "/dispatch-early" },
      { path: "/dispatch-flag" },
      { path: "/caller-errors" },
      { path: "/bind-on" },
      { path: "/bind-off" },
    ],
    judge: "workerd",
  },
  // nodejs_compat's timers whose callback throws (statewalker/cellb.dev#594): `process.nextTick`'s
  // exception reported at the global, in the microtasks' order.
  "node-timers-exceptions": { steps: [{ path: "/next-tick" }], judge: "workerd-serve" },
  // The global timers through the global object: the global ones, their exceptions logged, and
  // properties of it (assigned, read back).
  "node-timers-exceptions-global": {
    project: "node-timers-exceptions",
    steps: [{ path: "/global-this-timer" }, { path: "/global-assign" }],
    judge: "workerd-serve",
    siteGap: SITE_GLOBAL_OBJECT,
  },
  // nodejs_compat_v2's `process` through the global object: the global one, its ticks' exceptions
  // reported.
  "node-timers-exceptions-process": {
    project: "node-timers-exceptions",
    steps: [{ path: "/global-this-process" }],
    judge: "workerd-serve",
  },
  // nodejs_compat_v2's `setImmediate`: logged, as workerd's timers.
  "node-timers-exceptions-immediate": {
    project: "node-timers-exceptions",
    steps: [{ path: "/immediate" }],
    judge: "workerd-serve",
    browserGap: BROWSER_NO_NODE_TIMERS,
  },
  // workerd's `setImmediate` is a 0 ms timer, run among the others in the order they were set
  // (pinned in workerd-serve-differs.ts).
  "node-timers-order": {
    project: "node-timers-exceptions",
    steps: [{ path: "/order" }],
    judge: "workerd-serve",
    knownGap:
      "On Node, `setImmediate` is Node's, run in its event loop's check phase: before the 0 ms timers set before it (docs/gaps.md)",
    browserGap: BROWSER_NO_NODE_TIMERS,
  },
  // node:timers' timers (imported, required): logged, an interval going on.
  "node-timers-module": {
    steps: [{ path: "/node-timers" }],
    judge: "workerd-serve",
    browserGap: BROWSER_NO_NODE_TIMERS,
  },
  // The navigator through the global object (`globalThis.navigator`), with the flag and without.
  "compat-dated-global": {
    project: "compat-dated",
    steps: [{ path: "/global" }],
    judge: "workerd-serve",
    siteGap: SITE_GLOBAL_OBJECT,
  },
  "compat-early-global": {
    project: "compat-early",
    steps: [{ path: "/global" }],
    judge: "workerd-serve",
    siteGap: SITE_GLOBAL_OBJECT,
  },
  // A project's own `Cloudflare.compatibilityFlags` (every enable flag, compiled from its date and
  // flags) and `import.meta` (by the module registry its date picks), statewalker/cellb.dev#274.
  "compat-cloudflare-flags": {
    steps: [{ path: "/flags" }, { path: "/shape" }, { path: "/clone" }],
    judge: "workerd-serve",
  },
  "compat-cloudflare-flags-early": {
    steps: [{ path: "/flags" }, { path: "/shape" }, { path: "/clone" }],
    judge: "workerd-serve",
  },
  // Flags a project names that its date already turns on: workerd serve's warning about each in
  // the host's log, as it prints them at startup (statewalker/cellb.dev#561).
  "compat-redundant-flags": {
    steps: [{ path: "/" }],
    hostLog: true,
    judge: "workerd-serve",
  },
  // Which flagged classes are globals, by date and flags (statewalker/cellb.dev#585):
  // MessageChannel and MessagePort with expose_global_message_channel, the Performance classes
  // with enable_global_performance_classes (or enable_nodejs_perf_hooks_module), EventCounts never.
  "compat-global-classes": { steps: [{ path: "/" }], judge: "workerd-serve" },
  "compat-global-classes-early": {
    steps: [{ path: "/" }],
    judge: "workerd-serve",
    siteGap: SITE_GLOBAL_OBJECT,
  },
  "compat-global-classes-mid": {
    steps: [{ path: "/" }],
    judge: "workerd-serve",
    siteGap: SITE_GLOBAL_OBJECT,
  },
  "compat-global-classes-flags": {
    steps: [{ path: "/" }],
    judge: "workerd-serve",
    siteGap: SITE_GLOBAL_OBJECT,
  },
  // The Node.js version workerd's process reports (statewalker/cellb.dev#583): 24 with
  // nodejs_process_version_24 (2026-11-24), 22 without, none before enable_nodejs_process_v2.
  "compat-process-version": { steps: [{ path: "/" }], judge: "workerd-serve" },
  "compat-process-version-early": { steps: [{ path: "/" }], judge: "workerd-serve" },
  "compat-process-version-v1": { steps: [{ path: "/" }], judge: "workerd-serve" },
  // A body's Blob type by blob_standard_mime_type, and a Blob's string parts by
  // blob_string_parts_usvstring (statewalker/cellb.dev#591).
  "blob-mime-type": { steps: [{ path: "/" }], judge: "workerd-serve" },
  "blob-mime-type-legacy": {
    steps: [{ path: "/" }],
    judge: "workerd-serve",
    knownGap:
      "without blob_standard_mime_type workerd gives a body's Blob its `Content-Type` as it is; CellB parses it whatever the project's flags (workerd-serve-differs.ts, docs/gaps.md)",
  },
  "blob-string-parts": {
    steps: [{ path: "/" }],
    judge: "workerd-serve",
    knownGap:
      "a lone surrogate in a Blob's string part becomes U+FFFD (EF BF BD), as the host's Blob converts it, where workerd keeps it as WTF-8 (ED A0 80) until blob_string_parts_usvstring (workerd-serve-differs.ts, docs/gaps.md)",
  },
  "blob-string-parts-usv": { steps: [{ path: "/" }], judge: "workerd-serve" },
  // workerd's global timers: node:timers' `Timeout` under enable_nodejs_global_timers (implied by
  // nodejs_compat from 2026-02-10), numbers without it (statewalker/cellb.dev#582).
  "global-timers": { steps: [{ path: "/" }], judge: "workerd-serve" },
  "global-timers-numbers": { steps: [{ path: "/" }], judge: "workerd-serve" },
  "global-timers-promisify": {
    steps: [{ path: "/" }],
    judge: "workerd-serve",
    browserGap:
      "In a browser, `node:util` is the npm util package, whose `promisify.custom` is a symbol of its own, not `Symbol.for('nodejs.util.promisify.custom')`: `util.promisify(setTimeout)` calls node:timers' `setTimeout` with a callback last, which refuses its first argument (docs/gaps.md)",
  },
  "global-timers-promisify-off": { steps: [{ path: "/" }], judge: "workerd-serve" },
  "global-timers-object": {
    steps: [{ path: "/" }],
    judge: "workerd-serve",
    siteGap:
      "a site's modules get the timers by their bare names: `globalThis.setTimeout` is the realm's there (docs/gaps.md)",
  },
  // workerd's `URLPattern` at every date, and `Temporal` from 2026-12-01 (`temporal`) only
  // (statewalker/cellb.dev#584).
  "global-url-pattern": { steps: [{ path: "/" }], judge: "workerd-serve" },
  "global-temporal": {
    steps: [{ path: "/" }],
    judge: "workerd-serve",
    knownGap:
      "Node.js (22 and 24) has no `Temporal`, and CellB adds none: a polyfill is a large dependency (statewalker/cellb.dev#584, docs/gaps.md)",
  },
  "global-temporal-early": {
    steps: [{ path: "/" }],
    judge: "workerd-serve",
    siteGap: SITE_GLOBAL_OBJECT,
  },
  // WebCrypto's optional algorithm members given as `undefined` are absent (statewalker/cellb.dev#655).
  "webcrypto-undefined": { steps: [{ path: "/" }], judge: "workerd-serve" },
  // The global `process` is a writable property of the global object: an assignment replaces it
  // for `process` and `self.process` too, not for `node:process` (statewalker/cellb.dev#583).
  "global-process": {
    steps: [{ path: "/" }],
    judge: "workerd-serve",
    siteGap:
      "a site's modules get `process` by its bare name, bound when they load: an assignment to `globalThis.process` changes the realm's, not theirs (docs/gaps.md)",
  },
  "compat-import-meta": {
    steps: [{ path: "/meta" }, { path: "/resolve" }, { path: "/create-require" }],
    judge: "workerd-serve",
  },
  "compat-import-meta-legacy": {
    steps: [{ path: "/meta" }, { path: "/resolve" }, { path: "/create-require" }],
    judge: "workerd-serve",
  },
  "compat-import-meta-early": {
    steps: [{ path: "/meta" }, { path: "/resolve" }, { path: "/create-require" }],
    judge: "workerd-serve",
  },
  // A `no_bundle` project: modules loaded one by one, each with its own `import.meta`
  // (statewalker/cellb.dev#560).
  "modules-no-bundle": {
    steps: [{ path: "/meta" }, { path: "/modules" }, { path: "/require" }],
    judge: "workerd-serve",
    browserGap: NO_BUNDLE_IN_BROWSERS,
  },
  "modules-no-bundle-legacy": {
    steps: [{ path: "/meta" }, { path: "/modules" }, { path: "/require" }],
    judge: "workerd-serve",
    browserGap: NO_BUNDLE_IN_BROWSERS,
  },
  // A computed `import()` of anything but the project's one bundled module or a built-in rejects
  // with the registry's error, as on workerd serve (statewalker/cellb.dev#557).
  "modules-dynamic-import": {
    steps: [{ path: "/import" }, { path: "/builtins" }],
    judge: "workerd-serve",
  },
  "modules-dynamic-import-legacy": {
    steps: [{ path: "/import" }, { path: "/builtins" }],
    judge: "workerd-serve",
  },
  // An async generator's object, values and AsyncLocalStorage store, where a browser bundle
  // lowers `await` (statewalker/cellb.dev#587).
  "modules-async-generators": {
    steps: [{ path: "/shape" }, { path: "/values" }],
    judge: "workerd-serve",
  },
  "modules-async-generators-als": {
    project: "modules-async-generators",
    steps: [{ path: "/als" }],
    judge: "workerd-serve",
    siteGap:
      "an in-browser site keeps its async generators native: after an `await` in one, its body sees no AsyncLocalStorage store (docs/gaps.md)",
  },
  // What workerd refuses while a Worker's module is evaluated (statewalker/cellb.dev#569).
  // What workerd refuses at global scope (statewalker/cellb.dev#569): while the module is
  // evaluated, and in the microtasks queued then, `fetch()` and `connect()` throw workerd's error
  // (refused there in CellB as in workerd)…
  "modules-global-scope-io": { steps: [{ path: "/io" }], judge: "workerd-serve" },
  // …and random values and bindings' I/O, which CellB does not refuse yet.
  "modules-global-scope-random": {
    project: "modules-global-scope-io",
    steps: [{ path: "/random" }],
    judge: "workerd-serve",
    knownGap:
      "random values at global scope (`crypto.getRandomValues()`, `randomUUID()`, `subtle.generateKey()`): CellB's Worker code has the realm's `crypto`, which does not know its Worker's global scope (docs/gaps.md)",
  },
  "modules-global-scope-bindings": {
    project: "modules-global-scope-io",
    steps: [{ path: "/bindings" }],
    judge: "workerd-serve",
    knownGap:
      "a binding at global scope: CellB's `env` holds only the project's vars until its runtime exists, so `env.KV` is undefined there, where workerd's is the binding, whose calls throw (docs/gaps.md)",
  },
  "modules-create-require": {
    steps: [{ path: "/create" }, { path: "/require" }, { path: "/bases" }, { path: "/top-level" }],
    judge: "workerd-serve",
  },
  "modules-create-require-legacy": {
    steps: [{ path: "/create" }, { path: "/require" }, { path: "/bases" }, { path: "/top-level" }],
    judge: "workerd-serve",
  },
  "modules-create-require-namespace": {
    steps: [{ path: "/create" }, { path: "/require" }, { path: "/bases" }, { path: "/top-level" }],
    judge: "workerd-serve",
  },
  "assets-force": {
    steps: [
      "/",
      "/index.html",
      "/about",
      "/about/",
      "/about.html",
      "/docs",
      "/docs/",
      "/docs/index.html",
      "/secret.txt",
      "/notes.md",
      "/nope",
    ].map((path) => ({ path })),
    headers: ["location"],
    judge: "workerd-serve",
  },
  "assets-drop": {
    steps: [
      "/",
      "/index.html",
      "/about",
      "/about/",
      "/about.html",
      "/docs",
      "/docs/",
      "/docs/index.html",
      "/secret.txt",
      "/notes.md",
      "/nope",
    ].map((path) => ({ path })),
    headers: ["location"],
    judge: "workerd-serve",
  },
  // Assets with a Worker and no static routing (statewalker/cellb.dev#510–#512): `/cdn-cgi/` is
  // routed like any path (an asset under it is served, else the Worker or `not_found_handling`),
  // no Miniflare debug header, and the warnings about `_redirects`/`_headers` in the host's log.
  "assets-routing": {
    steps: [
      { path: "/cdn-cgi/trace" },
      { path: "/cdn-cgi/trace", headers: { "sec-fetch-mode": "navigate" } },
      { path: "/cdn-cgi/hello.txt" },
      { method: "POST", path: "/cdn-cgi/trace" },
      { path: "/nope", headers: { "sec-fetch-mode": "navigate" } },
      { path: "/old" },
      { path: "/x" },
    ],
    headers: ["location", "x-routing", "x-mf-additional-response-log"],
    hostLog: true,
    judge: "workerd-serve",
  },
  "isolation-api": {
    steps: [{ path: "/" }, { path: "/facet" }, { path: "/error" }, { path: "/stream" }],
    judge: "workerd",
  },
  // What `require()` in a loaded Worker's CommonJS module gives, and its errors, by the loaded
  // code's own date and flags (statewalker/cellb.dev#562).
  "wd-loader-require": {
    project: "wd-loader-modules",
    steps: ["new", "legacy", "legacy-copy", "old", "early", "new-namespace"].map((c) => ({
      path: `/require/${c}`,
    })),
    judge: "workerd",
    // Assigning to the namespace `require()` gives for an ES module without a default export
    // throws in strict mode, where workerd's sloppy-mode CommonJS ignores it.
    cspGap:
      "a loaded CommonJS module runs in strict mode under a Content Security Policy without 'unsafe-eval' (cellb.dev's own), so assigning to the namespace `require()` gives for an ES module throws `TypeError: Cannot assign to property`, where workerd's sloppy-mode module leaves it unchanged",
  },
  // A loaded Worker's own `Cloudflare` global and each of its modules' own `import.meta`, by the
  // loaded code's date and flags, not its loader's (statewalker/cellb.dev#559).
  "wd-loader-meta": {
    project: "wd-loader-modules",
    steps: ["new", "legacy", "old"].map((c) => ({ path: `/meta/${c}` })),
    judge: "workerd",
  },
  // A computed `import()` in a loaded Worker's modules: its modules, the built-ins and workerd's
  // errors, by the loaded code's own date and flags (statewalker/cellb.dev#557).
  "wd-loader-import": {
    project: "wd-loader-modules",
    steps: [{ path: "/import/new" }, { path: "/import/legacy" }],
    judge: "workerd",
  },
  // A Node.js module of loaded code, imported statically and by a computed specifier: the same
  // module on workerd.
  "wd-loader-import-node": {
    project: "wd-loader-modules",
    steps: [{ path: "/import-node/new" }, { path: "/import-node/legacy" }],
    judge: "workerd",
  },
  // What a loaded Worker's own global scope refuses, while its loader runs a request
  // (statewalker/cellb.dev#569).
  "wd-loader-global-scope": {
    project: "wd-loader-modules",
    steps: [{ path: "/global-scope/new" }],
    judge: "workerd",
  },
  "d1-details": {
    steps: [{ path: "/session" }, { path: "/refused" }, { path: "/pitr" }],
    // A D1 bookmark is the time (12 hex digits) and a count.
    textMask: [['"[0-9a-f]{12}-([0-9a-f]{8})"', '"<time>-$1"']],
    judge: "workerd-serve",
  },
  "do-ids": {
    steps: [{ path: "/" }],
    mask: ["uniqueId"],
    judge: "workerd-serve",
    workerdFormatOnly: "a named object's id is derived as each storage format derives it",
  },
  // Promises a Durable Object makes and another request settles (statewalker/cellb.dev#339).
  "do-cross-request-promises": {
    steps: [{ path: "/" }],
    judge: "workerd-serve",
    siteGap: SITE_WITH_RESOLVERS,
  },
  // Its `new Promise(executor)` and subclass cases (pinned in workerd-serve-differs.ts).
  "do-cross-request-promises-executor": {
    project: "do-cross-request-promises",
    steps: [{ path: "/executor" }],
    judge: "workerd-serve",
    knownGap:
      "new Promise(executor)'s resolvers called from another request settle at once: Worker code's Promise stays the realm's (statewalker/cellb.dev#339, docs/gaps.md)",
  },
  // An object that resets (its blockConcurrencyWhile() callback or its constructor throws, its
  // code calls ctx.abort()): what its callers get (`durableObjectReset`) and which stubs stay
  // broken (statewalker/cellb.dev#552), in each error serialization mode.
  ...Object.fromEntries(
    ["", "-legacy"].map((variant) => [
      `do-reset${variant}`,
      {
        steps: ["/kinds", "/stubs", "/abort", "/constructor", "/fetch"].map((path) => ({ path })),
        judge: "workerd-serve",
      } satisfies Scenario,
    ]),
  ),
  // A facet's stub over JS RPC: what it throws and returns, a method it lacks, and a facet that
  // resets (statewalker/cellb.dev#551), in each error serialization mode.
  ...Object.fromEntries(
    ["", "-legacy"].map((variant) => [
      `facet-rpc${variant}`,
      {
        steps: ["/errors", "/results", "/reset"].map((path) => ({ path })),
        judge: "workerd-serve",
      } satisfies Scenario,
    ]),
  ),
  "kv-details": { judge: "workerd-serve", steps: [{ path: "/" }] },
  "storage-details": {
    steps: [{ path: "/kv" }, { path: "/sql" }, { path: "/txn" }, { path: "/alarms" }],
    judge: "workerd-serve",
  },
  // sql.ingest() is workerd's only under the `experimental` flag, which the project has not.
  "sql-ingest": { steps: [{ path: "/" }], judge: "workerd-serve" },
  "miniflare2-details": {
    steps: ["/storage", "/stub"].map((path) => ({ path })),
    judge: "workerd-serve",
  },
  "queues-details": {
    judge: "workerd-serve",
    steps: [{ path: "/validate" }, { path: "/send" }, { waitMs: 3500 }, { path: "/log" }],
    mask: ["oldestMessageTimestamp"],
  },
  // version is the MD5 of a random store version; uploaded is a clock reading
  "r2-details": {
    steps: [{ path: "/" }],
    mask: ["version", "uploaded"],
    judge: "workerd-serve",
  },
  "worker-details": {
    steps: [
      ...["/throw", "/not-response", "/rpc", "/cf", "/headers", "/redirect", "/passthrough"].map(
        (path) => ({ path }),
      ),
      {
        path: "/cf-ip",
        headers: { "x-forwarded-for": "203.0.113.7", "cf-connecting-ip": "203.0.113.8" },
      },
    ],
    headers: ["location", "set-cookie", "x-multi"],
    // stack frames point into each engine's own bundle
    textMask: [[" \\[at [^\\]]*\\]", ""]],
    judge: "workerd-serve",
  },
  // Calls and property reads on a stub call's pending result (promise pipelining).
  "worker-details-pipeline": {
    project: "worker-details",
    steps: [{ path: "/pipeline" }],
    judge: "workerd-serve",
  },
  // cloudflare:workers beyond the base classes, and ctx.exports of a class with no binding.
  "workers-module": {
    steps: [{ path: "/names" }, { path: "/exports" }],
    judge: "workerd-serve",
  },
  "isolation-api-pipeline": {
    project: "isolation-api",
    steps: [{ path: "/pipeline" }],
    judge: "workerd",
  },
  // An RpcTarget returned by a Durable Object method: celld refuses it, workerd passes it.
  "worker-details-rpc-target": {
    project: "worker-details",
    steps: [{ path: "/rpc-target" }],
    judge: "workerd-serve",
  },
  "ws-details": {
    steps: [
      { ws: "/?tag=red", send: ["hello", "ping", "info"], receive: 3 },
      { path: "/no-upgrade" },
      { path: "/pair" },
      { path: "/close-before-accept" },
    ],
    judge: "workerd-serve",
  },
  // The base classes' constructor checks, as JSG gives them (statewalker/cellb.dev#274).
  "entrypoint-construct": {
    steps: [{ path: "/stateless" }, { path: "/durable-object" }],
    judge: "workerd-serve",
  },
  // close() codes and reasons by compatibility date and flags (statewalker/cellb.dev#274).
  "ws-close-rules": { steps: [{ path: "/codes" }, { path: "/reasons" }], judge: "workerd-serve" },
  "ws-close-rules-dated": {
    steps: [{ path: "/codes" }, { path: "/reasons" }],
    judge: "workerd-serve",
  },
  "ws-close-rules-pedantic": {
    steps: [{ path: "/codes" }, { path: "/reasons" }],
    judge: "workerd-serve",
  },
  // The global `importScripts`, by date and flag (no_global_importscripts, statewalker/cellb.dev#274).
  // Where Worker code has none, a site's `self.importScripts` is a browser worker's own.
  ...Object.fromEntries(
    ["", "-legacy", "-early", "-early-on"].map((variant) => [
      `import-scripts${variant}`,
      {
        steps: [{ path: "/" }],
        judge: "workerd-serve",
        ...(variant === "" || variant === "-early-on"
          ? {
              siteGap:
                "a site's modules get Workers globals by their bare names: `globalThis.importScripts` and `self.importScripts` are the realm's there (statewalker/cellb.dev#274)",
            }
          : {}),
      } satisfies Scenario,
    ]),
  ),
  // A connect() socket's `protocol`, by date and flag (udp_ingress, statewalker/cellb.dev#274).
  ...Object.fromEntries(
    ["", "-off", "-early", "-early-on"].map((variant) => [
      `socket-protocol${variant}`,
      { steps: [{ path: "/" }], judge: "workerd-serve" } satisfies Scenario,
    ]),
  ),
  // A refused connect()'s error by port: to 80 or 443 it adds workerd's hint to use fetch()
  // (statewalker/cellb.dev#586).
  "socket-fetch-port": { steps: [{ path: "/" }], judge: "workerd-serve" },
  // `self`, the Worker's global scope, on every host (statewalker/cellb.dev#581).
  "global-self": { steps: [{ path: "/" }], judge: "workerd-serve" },
  // The timers and `self` as writable properties of the global object: an assignment through it
  // is what the bare names read, and a module declaring such a name keeps its own
  // (statewalker/cellb.dev#581, #582).
  "global-assign": {
    steps: ["/declared", "/timers", "/self", "/"].map((path) => ({ path })),
    judge: "workerd-serve",
    siteGap:
      "a site's modules get the timers and `self` by their bare names, bound when they load: an assignment to `globalThis.setTimeout` changes the realm's and not theirs (docs/gaps.md)",
  },
  // Whether a WebSocketPair end replies to a close frame by itself, by date and flag
  // (web_socket_auto_reply_to_close), and as accept({ allowHalfOpen }) says; a hibernatable end
  // never does (statewalker/cellb.dev#274).
  ...Object.fromEntries(
    ["", "-manual", "-early", "-early-on"].map((variant) => [
      `ws-auto-reply${variant}`,
      {
        steps: [
          ...["/default", "/half-open", "/no-half-open", "/no-code", "/reply-in-listener"],
          ...["/options", "/hibernatable", "/hibernatable-reply"],
        ].map((path) => ({ path })),
        judge: "workerd-serve",
      } satisfies Scenario,
    ]),
  ),
  // Errors at each serializing boundary, in the mode the compatibility date or flag chooses
  // (enhanced_error_serialization, statewalker/cellb.dev#350).
  ...Object.fromEntries(
    ["", "-dated", "-enhanced", "-legacy"].map((variant) => [
      `error-serialization${variant}`,
      {
        steps: [
          { path: "/clone" },
          { path: "/rpc" },
          { path: "/do" },
          { path: "/target" },
          { path: "/do-target" },
          { path: "/fetch" },
          { path: "/storage" },
          { path: "/ws" },
          { path: "/queue/send" },
          { waitMs: 2500 },
          { path: "/queue/log" },
        ],
        judge: "workerd-serve",
      } satisfies Scenario,
    ]),
  ),
  // A RequestInit's `cache` by cache_option_enabled (2024-11-11): refused by `new Request()` and
  // `fetch()` without it, by date or by cache_option_disabled.
  ...Object.fromEntries(
    ["", "-on", "-off"].map((variant) => [
      `cache-option${variant}`,
      { steps: [{ path: "/" }], judge: "workerd-serve" } satisfies Scenario,
    ]),
  ),
  // The same through a Workflow (workerd's engine is a service of its own, dated 2026-01-01): a
  // step's result and thrown error as run() gets them, and run()'s error as the status reports it.
  ...Object.fromEntries(
    ["", "-enhanced"].map((variant) => [
      `error-serialization-workflows${variant}`,
      {
        steps: [
          { path: "/create?id=s&kind=steps" },
          { path: "/create?id=c&kind=custom" },
          { path: "/create?id=t&kind=type" },
          { waitMs: 1500 },
          { path: "/status?id=s" },
          { path: "/status?id=c" },
          { path: "/status?id=t" },
        ],
        judge: "workerd-serve",
      } satisfies Scenario,
    ]),
  ),
  "kv-values": { steps: [{ path: "/write" }, { path: "/read" }], judge: "workerd-serve" },
  "alarm-retry": {
    steps: [{ path: "/arm?in=300" }, { waitMs: 9000 }, { path: "/" }],
    judge: "workerd-serve",
  },
  "r2-api": {
    steps: ["put", "head", "get", "range", "json", "list", "delete"].map((s) => ({
      path: `/${s}`,
    })),
    judge: "workerd-serve",
  },
  // Header values and status texts of any text, kept as their UTF-8 (statewalker/cellb.dev#530).
  // A request header here is its bytes, one character each: the UTF-8 of "€" and "é", a lone
  // 0xE9, bytes no UTF-8 holds.
  "headers-text": {
    steps: [
      ...["/construct", "/status", "/names", "/values"].map((path) => ({ path })),
      {
        path: "/echo",
        headers: {
          "x-text": "\u00e2\u0082\u00ac",
          "x-latin1": "\u00c3\u00a9",
          "x-lone": "\u00e9",
          "x-invalid": "\u00ff\u00fe\u0080",
        },
      },
      { path: "/wire" },
      { path: "/wire-copy", headers: { "x-in": "\u00e9 \u00e2\u0082\u00ac" } },
      { path: "/wire-json" },
      { path: "/binding" },
      { path: "/binding?via=do" },
    ],
    headers: ["x-text", "x-latin1", "x-tokyo", "x-in"],
    judge: "workerd-serve",
  },
  // Header names above U+007F, and the empty one, which workerd takes (statewalker/cellb.dev#531).
  "headers-text-names": {
    project: "headers-text",
    steps: [{ path: "/wide-names" }],
    judge: "workerd-serve",
    knownGap:
      "a header name above U+007F, or an empty one, is refused (`TypeError: Invalid header name.`): CellB's Headers are built over the host's, which holds no such name (docs/gaps.md)",
  },
  // Each level of the console, a Durable Object's too: workerd serve writes console.warn and
  // error on stderr, where its own messages go too (statewalker/cellb.dev#537).
  "console-levels": {
    steps: [{ path: "/levels" }, { path: "/lines" }, { path: "/object" }],
    logs: true,
    judge: "workerd-serve",
  },
  // What crosses between Workers as workerd serve gives it (statewalker/cellb.dev#274): the
  // reason phrase of a response with no status text, `ctx.exports.default`, immutable headers.
  "worker-api-texts": {
    steps: [
      ...[200, 201, 204, 299, 306, 404, 418, 425, 509, 599].map((status) => ({
        path: `/reason?status=${status}`,
      })),
      ...["/reason?status=404&text=", "/reason?status=404&text=Gone%20away"].map((path) => ({
        path,
      })),
      ...["/redirect", "/json", "/throw", "/pass"].map((path) => ({ path })),
      ...["/cross", "/assets", "/exports", "/immutable"].map((path) => ({ path })),
    ],
    statusText: true,
    judge: "workerd-serve",
  },
  // The Cache API as workerd serve keeps it (statewalker/cellb.dev#534): put, match and delete on
  // the default and named caches, what is stored or refused and the errors, conditional and range
  // matches, cache keys, the API's shape, and its I/O refused at global scope.
  "cache-api": {
    steps: [
      "/outside",
      "/basic",
      "/refusals",
      "/storable",
      "/conditional",
      "/ranges",
      "/methods",
      "/options",
      "/keys",
      "/named",
      "/args",
      "/shape",
    ].map((path) => ({ path })),
    // A multipart answer's boundary is random.
    textMask: [["workerd-boundary-[0-9a-f]{32}", "workerd-boundary-<random>"]],
    judge: "workerd-serve",
  },
  // How long entries live (max-age, s-maxage, Age, Expires, Last-Modified), and that they are
  // still there once workerd serve restarts on the same state directory.
  "cache-api-expiry": {
    project: "cache-api",
    steps: [
      { path: "/expiry-put" },
      { waitMs: 2500 },
      { path: "/expiry-get" },
      { path: "/persist-put" },
      { waitMs: 1100 },
      { restart: true },
      { path: "/persist-get" },
    ],
    judge: "workerd-serve",
  },
  // A body put with `Content-Encoding: gzip` is stored compressed; the size limits of an entry.
  "cache-api-encoding": {
    project: "cache-api",
    steps: [{ path: "/encoding" }, { path: "/limits" }],
    judge: "workerd-serve",
  },
  // A body's stream put as workerd's pump reads it: a string as its UTF-8, a value neither bytes
  // nor text failing the put (statewalker/cellb.dev#589).
  "cache-api-chunks": {
    project: "cache-api",
    steps: [{ path: "/chunks" }],
    judge: "workerd-serve",
  },
  // A text body with a lone surrogate is stored as its WTF-8 (statewalker/cellb.dev#568).
  "cache-api-text-bytes": {
    project: "cache-api",
    steps: [{ path: "/text-bytes" }],
    judge: "workerd-serve",
  },
  // A body of no bytes put with `Content-Encoding: gzip`: stored as none, it does not decompress.
  "cache-api-gzip-empty": {
    project: "cache-api",
    steps: [{ path: "/encoding-empty" }],
    judge: "workerd-serve",
  },
  // A body put with `Content-Encoding: br` is stored compressed with Brotli.
  "cache-api-brotli": {
    project: "cache-api",
    steps: [{ path: "/brotli" }],
    judge: "workerd-serve",
    browserGap:
      "Chromium has no Brotli codec (CompressionStream and DecompressionStream take gzip, deflate and deflate-raw), and CellB bundles none: a `Content-Encoding: br` body is stored as it is, its Content-Length its own (docs/gaps.md)",
  },
  // A Fetcher follows the redirects the other side answers, as the request's `redirect` mode
  // asks (statewalker/cellb.dev#532): `ctx.exports`, a Durable Object's stub, the assets binding;
  // a service binding in fetcher-redirects-services.
  "fetcher-redirects": {
    steps: [
      ...["hop", "default", "object"].map((via) => ({ path: `/run?via=${via}` })),
      ...["/assets", "/requests", "/incoming", "/pass?status=302&to=/echo", "/pass-object"].map(
        (path) => ({ path }),
      ),
    ],
    headers: ["location"],
    judge: "workerd-serve",
  },
  "fetcher-redirects-services": {
    steps: ["/run?via=self", "/run?via=hop", "/pass?status=302&to=/echo", "/loader"].map(
      (path) => ({ path }),
    ),
    headers: ["location"],
    judge: "workerd",
  },
  // An answer made with `encodeBody: "manual"` through a service binding: read decoded, sent on as
  // it came (statewalker/cellb.dev#574).
  "fetcher-encoded-services": {
    project: "fetcher-redirects-services",
    // (Not its `content-encoding`: Miniflare's entry Worker compresses a JSON answer, as
    // Cloudflare's edge does; the JSON says which encoding the Worker read.)
    steps: ["self", "hop"].flatMap((via) =>
      [`/encoded?via=${via}`, `/encoded-pass?via=${via}`].map((path) => ({ path })),
    ),
    judge: "workerd",
  },
  // The same from a loaded Worker's isolate.
  "fetcher-encoded-loader": {
    project: "fetcher-redirects-services",
    steps: [{ path: "/encoded?via=loader" }, { path: "/encoded-pass?via=loader" }],
    judge: "workerd",
  },
  // The Headers, Request and Response of code a Worker Loader loads: workerd's, by the code's own
  // date and flags, before cache_option_enabled, with it alone and with cache_no_cache_enabled
  // (statewalker/cellb.dev#590); a module of it that declares those names (and `fetch`) at its top
  // level has its own. Its `process`, `Buffer` and `global` are its own nodejs_compat_v2's
  // (statewalker/cellb.dev#554).
  "loader-own-classes": {
    project: "fetcher-redirects-services",
    steps: [
      ...["2024-01-01", "2025-01-01", "2026-01-01"].map((date) => `date=${date}`),
      "date=2026-01-01&flag=nodejs_compat",
    ].map((query) => ({ path: `/loader-classes?${query}` })),
    judge: "workerd",
  },
  // The Fetchers a loaded Worker is given, and its own `ctx.exports`, called under its own date
  // and flags, which differ from its loader's (2026-01-01): workerd's caller isolate builds the
  // request and follows its redirects (statewalker/cellb.dev#609). An error its loader's
  // entrypoint throws keeps its class.
  "loader-fetcher-flags": {
    project: "fetcher-redirects-services",
    steps: [
      "date=2026-01-01&rpc&own",
      "date=2026-01-01&flag=fetch_redirect_error&flag=retain_authorization_on_cross_origin_redirect&rpc&own",
      "date=2024-01-01&flag=enable_ctx_exports&own",
    ].map((query) => ({ path: `/loader-fetchers?${query}` })),
    judge: "workerd",
  },
  // The same under `fetch_redirect_error` and `retain_authorization_on_cross_origin_redirect`.
  "fetcher-redirect-flags": {
    steps: [
      ...["hop", "default", "object"].map((via) => ({ path: `/run?via=${via}` })),
      { path: "/requests" },
      { path: "/assets" },
    ],
    judge: "workerd-serve",
  },
  // What crosses a Fetcher besides its redirects: the request's AbortSignal, header values that
  // are empty, a request body's framing, credentials in a URL; AbortSignal's own texts.
  "fetcher-crossing": {
    steps: [
      ...["hop", "default", "object"].flatMap((via) =>
        [`/case/abort?via=${via}`, `/case/cross?via=${via}`].map((path) => ({ path })),
      ),
      ...[
        "/case/reasons?via=hop",
        "/case/abort-assets",
        "/case/requests",
        "/case/texts",
        "/case/lengths?via=hop&body=responseBody",
      ].map((path) => ({ path })),
    ],
    judge: "workerd-serve",
  },
  // An answer made with `encodeBody: "manual"` crosses a Fetcher: read decoded, sent on as it
  // came (statewalker/cellb.dev#574).
  "fetcher-encoded": {
    project: "fetcher-crossing",
    steps: ["hop", "default", "object"].flatMap((via) =>
      [
        `/case/encoded?via=${via}`,
        `/case/encoded-pass?via=${via}`,
        // Asked for as it is sent (`encodeResponseBody: "manual"`, statewalker/cellb.dev#608);
        // such an answer sent on is P544's (test/p535-fleet-node-wire.test.ts).
        `/case/as-sent?via=${via}`,
      ].map((path) => ({ path })),
    ),
    headers: ["content-encoding"],
    judge: "workerd-serve",
  },
  // A Blob's stream, whose length workerd knows, crosses a Fetcher with a `content-length`
  // (statewalker/cellb.dev#604): a Blob's, a File's, a slice's, one a body read, an empty one's.
  "fetcher-crossing-lengths": {
    project: "fetcher-crossing",
    steps: [
      ...["blobStream", "fileStream", "sliceStream", "readBlobStream", "emptyBlobStream"].map(
        (body) => ({ path: `/case/lengths?via=hop&body=${body}` }),
      ),
      { path: "/case/lengths?via=object&body=blobStream" },
    ],
    judge: "workerd-serve",
  },
  // workerd's Request by the project's date and flags (statewalker/cellb.dev#274): the methods it
  // takes, its `cache` modes, its `cf`, and what a Fetcher sends for them (the headers a cache
  // mode adds, the `cf` the far side reads), either side of each flag's date.
  ...Object.fromEntries(
    ["", "-off", "-2025-09", "-2025", "-early", "-early-on"].map((variant) => [
      `request-flags${variant}`,
      {
        steps: ["/methods", "/cache", "/cache-sent", "/cf"].map((path) => ({ path })),
        judge: "workerd-serve",
      } satisfies Scenario,
    ]),
  ),
  // The bodies a Request, a Response and a Fetcher read as iterables (fetch_iterable_type_support,
  // on from 2026-02-19) or as text, and the objects its override adjustment keeps as text: by
  // date, turned off by flag, by date before, and the flag alone (no adjustment before 2026-01-15).
  ...Object.fromEntries(
    ["", "-off", "-2025", "-early-on"].map((variant) => [
      `request-bodies${variant}`,
      {
        project: `request-flags${variant}`,
        steps: [{ path: "/bodies" }],
        judge: "workerd-serve",
      } satisfies Scenario,
    ]),
  ),
  // A Request's and a Response's `cf`: the dictionary's type checks, the copy kept and the copies
  // made of it; a Fetcher's answer has none (statewalker/cellb.dev#567).
  "request-cf": {
    project: "request-flags",
    steps: [{ path: "/cf-kinds" }],
    judge: "workerd-serve",
  },
  // A text body with a lone surrogate, which workerd's Body holds as WTF-8 (the surrogate as its
  // own three bytes), with a text's content type; copies, clones and a Fetcher keep the bytes
  // (statewalker/cellb.dev#568).
  "request-text-bytes": {
    project: "request-flags",
    steps: [{ path: "/text-bytes" }],
    judge: "workerd-serve",
  },
  // The values of a body's stream as workerd takes them: read by the Body methods as bytes if they
  // are buffers, refused otherwise; sent through a Fetcher and on the wire, a string as its UTF-8,
  // a value neither bytes nor text failing the body (statewalker/cellb.dev#589).
  "request-chunks": {
    project: "request-flags",
    steps: [
      { path: "/chunks" },
      ...["strings", "buffers"].map((k) => ({ path: `/chunks-answer?k=${k}` })),
    ],
    judge: "workerd-serve",
  },
  // A view of a SharedArrayBuffer as a body's value, read and sent as its bytes.
  "request-chunks-shared": {
    project: "request-flags",
    steps: [{ path: "/chunks?kinds=shared" }, { path: "/chunks-answer?k=shared" }],
    judge: "workerd-serve",
    browserGap:
      "the browser specs' pages are not cross-origin isolated, so they have no SharedArrayBuffer",
  },
  // A Request's `signal` is the one it was given, which copies and clones keep; an incoming
  // request's too, by date (enable_request_signal, on from 2026-11-17), as workerd's Request holds
  // it (statewalker/cellb.dev#610).
  ...Object.fromEntries(
    ["", "-2025"].map((variant) => [
      `request-signals${variant}`,
      {
        project: `request-flags${variant}`,
        steps: [{ path: "/signal" }],
        judge: "workerd-serve",
      } satisfies Scenario,
    ]),
  ),
  // `redirect: "error"` taken by date (fetch_redirect_error, 2026-12-22), a date after workerd's
  // release that `workerd serve` takes from that day.
  "request-flags-dated": { steps: [{ path: "/redirect" }], judge: "workerd-serve" },
  // A TRACE request, which workerd takes and the host's Request refuses (pinned in
  // workerd-serve-differs.ts).
  "request-flags-trace": {
    project: "request-flags",
    steps: [{ path: "/trace" }],
    judge: "workerd-serve",
    knownGap:
      "TRACE, which kj knows and the Fetch standard forbids: the host's Request refuses it (workerd-serve-differs.ts, docs/gaps.md)",
  },
  // `ctx.exports` holds a declared workflow as that workflow, and no other Workflow class nor the
  // classes of the services the bindings use (statewalker/cellb.dev#533).
  "workflow-exports": {
    steps: [{ path: "/keys" }, { path: "/flow" }, { path: "/tags" }, { path: "/use" }],
    judge: "workerd-serve",
  },
};

// workerd's own Durable Object tests, unchanged (conformance/workerd-tests, generated by
// scripts/vendor-workerd-tests.mjs): GET / runs every `test` export inside the worker and
// answers each one's outcome. Per-project adjustments (knownGap, textMask, …) go here.
// websocket-constructor-test.js: two exports split off (wd-websocket-constructor-gaps), on the
// host's WebSocket and CloseEvent, which CellB wraps to answer as workerd.
const WS_GAPS = ["binaryTypeSetterInvalid", "closeReasonUSVString"];
const WS_CONSTRUCTOR_OTHERS = [
  "binaryMessageDeliveredAsArrayBuffer",
  "binaryMessageDeliveredAsBlob",
  "binaryTypeDefaultsToBlob",
  "binaryTypeSetterValid",
  "binaryTypeSwitchMidStream",
  "binaryTypeWebSocketPairDefault",
  "closeCode1000Succeeds",
  "closeCode3000To4999Succeeds",
  "closeCodeSpecInvalid",
  "closeReasonExact123Bytes",
  "closeReasonMultibyteExceeds",
  "closeReasonTooLong",
  "duplicateProtocols",
  "emptyProtocolsArray",
  "invalidProtocolToken",
  "singleProtocolString",
];
// worker-loader-test.js exports cellb answers as workerd does (its vendored runner skips the
// Python, tails and inheritGlobalOutbound ones). facetUafRegression calls gc(), which neither has.
const WL_AGREE = [
  "abortIsolateDynamic",
  "abortIsolateDynamicAnonymous",
  "asyncCodeLoader",
  "basics",
  "codeLoaderException",
  "compatDateFlags",
  "ctxExports",
  "doStubViaEnv",
  "doStubViaProps",
  "doStubViaRpcParam",
  "facets",
  "facetUafRegression",
  "justLoad",
  "moduleTypes",
  "nullGlobalOutbound",
  "overrideGlobalOutbound",
  "passEnv",
  "passEnvCaps",
  "regressionDeadIoContextGetCode",
  "startupException",
  "suggestWorkerBundlerForTypeScriptModules",
  "wasmModules",
];
const wdOverrides: Record<string, Partial<Scenario>> = {
  // `default` (most of sql-test.js) is split off (wd-sql-default): cellb's SQLite answers part of it
  // otherwise. testRollbackKvInit reports the alarm time it finds (Date.now() + a year).
  // testCursorClose is split off too (wd-sql-cursor-close).
  "wd-sql": {
    judge: "workerd-serve",
    steps: [{ path: "/?skip=default,testCursorClose" }],
    textMask: [["\\b1\\d{12}\\b", "<ms>"]],
  },
  "wd-actor-fetch-rejection": { judge: "workerd-serve" },
  "wd-actor-stub": { judge: "workerd-serve" },
  // js-rpc-streams-cancel-reason-mixed-test.js, its two same-mode cells (statewalker/cellb.dev#282),
  // on workerd through Miniflare: `workerd serve` has no service bindings.
  "wd-js-rpc-streams-cancel-reason-enhanced": { judge: "workerd" },
  "wd-js-rpc-streams-cancel-reason-legacy": { judge: "workerd" },
  "wd-stub-storage": { judge: "workerd-serve" },
  // wd-rpc-stub-gc-warning and wd-worker-loader-gc call gc(), which workerd's own test runs expose
  // (--expose-gc); the workerd that records them (Miniflare runs it without the flag) and cellb
  // have none, so both answer "ReferenceError: gc is not defined" and agree on that failure: a
  // recorded failure, not a pass. Nothing after the first gc() is checked
  // (statewalker/cellb.dev#282 keeps them open). A gc global would turn them red.
  "wd-als": {
    judge: "workerd-serve",
    browserGap:
      "AsyncLocalStorage in a browser carries its stores only through code it can see: a custom thenable loses the store (docs/gaps.md)",
  },
  "wd-websocket-buffered-amount": { judge: "workerd-serve" },
  "wd-actor-cross-context-promise": {
    judge: "workerd-serve",
    siteGap: SITE_WITH_RESOLVERS,
  },
  "wd-actor-block-concurrency-timer": { judge: "workerd-serve" },
  "wd-websocket-handlers": { judge: "workerd-serve" },
  "wd-websocket-send-before-open": { judge: "workerd-serve" },
  "wd-websocket-send-before-open-legacy": { judge: "workerd-serve" },
  "wd-websocket-send-blob": { judge: "workerd-serve" },
  "wd-websocket-hibernation": { judge: "workerd-serve" },
  "wd-websocket-constructor": {
    steps: [{ path: `/?skip=${WS_GAPS.join(",")}` }],
    judge: "workerd-serve",
  },
  "wd-websocket-allow-half-open": { judge: "workerd-serve" },
  "wd-worker-loader": { judge: "workerd" },
  "wd-worker-loader-gc": { judge: "workerd" },
  "wd-jsrpc-callback-trace": { judge: "workerd" },
  "wd-jsrpc-pipelined-trace": { judge: "workerd" },
  "wd-jsrpc-timing": { judge: "workerd" },
  "wd-rpc-stub-gc-warning": { judge: "workerd" },
  "wd-actor-alarms": { judge: "workerd-serve" },
  "wd-actor-alarms-delete": { judge: "workerd-serve" },
  "wd-actor-alarms-in-memory": { judge: "workerd-serve" },
  "wd-actor-block-concurrency-depth": { judge: "workerd-serve" },
  "wd-actor-kv": { judge: "workerd-serve" },
  "wd-delete-all-deletes-alarm-disabled": { judge: "workerd-serve" },
  "wd-delete-all-deletes-alarm-enabled": { judge: "workerd-serve" },
  "wd-durable-object-offpeak-hint": { judge: "workerd-serve" },
  "wd-sql-resizable-arraybuffer": { judge: "workerd-serve" },
  "wd-sql-restrict-names": { judge: "workerd-serve" },
  "wd-sync-kv": { judge: "workerd-serve" },
};
// Stubs passed into a loaded Worker (env, props, arguments), on their own: workerd passes them,
// where celld refuses to clone them.
const WL_STUBS = ["basics", "doStubViaEnv", "doStubViaProps", "doStubViaRpcParam"];
scenarios["wd-worker-loader-stubs"] = {
  project: "wd-worker-loader",
  steps: [{ path: `/?skip=${WL_AGREE.filter((n) => !WL_STUBS.includes(n)).join(",")}` }],
  judge: "workerd",
};
scenarios["wd-websocket-constructor-gaps"] = {
  project: "wd-websocket-constructor",
  steps: [{ path: `/?skip=${WS_CONSTRUCTOR_OTHERS.join(",")}` }],
  judge: "workerd-serve",
};
// sql-test.js at workerd d37a9a3: cursor.close(), and SQLITE_LOCKED while a stepped cursor is open.
scenarios["wd-sql-cursor-close"] = {
  project: "wd-sql",
  judge: "workerd-serve",
  steps: [
    {
      path: "/?skip=default,testCursorCloseInOtherDurableObject,testCursorUaf,testMultiStatement,testRollbackKvInit,testSessionsAPIBookmark",
    },
  ],
  // celld refuses the DROP as locked without SQLITE_LOCKED in the message; cellb words it as
  // workerd (statewalker/cellb.dev#338).
};
scenarios["miniflare2-details-relative-url"] = {
  project: "miniflare2-details",
  steps: [{ path: "/stub-relative" }],
  judge: "workerd-serve",
};
scenarios["wd-sql-default"] = {
  project: "wd-sql",
  steps: [
    {
      path: "/?skip=testCursorClose,testCursorUaf,testMultiStatement,testRollbackKvInit,testSessionsAPIBookmark",
    },
  ],
  judge: "workerd-serve",
  knownGap:
    "JSON subtypes through subqueries and compound SELECTs of more than 5 terms, which workerd's patched SQLite has and node:sqlite cannot do (workerd-serve-differs.ts, docs/gaps.md)",
};

for (const name of wdProjects as string[])
  scenarios[name] = { steps: [{ path: "/" }], ...wdOverrides[name] };
// The vendored runner runs the tests only for its own requests; every other request reaches the
// test module's default export (statewalker/cellb.dev#282).
const wdSet = new Set(wdProjects as string[]);
for (const [name, s] of Object.entries(scenarios))
  if (wdSet.has(s.project ?? name))
    s.steps = s.steps.map((st) =>
      "path" in st ? { ...st, headers: { ...st.headers, "x-wd-runner": "1" } } : st,
    );

export interface Exchange {
  request: string;
  headers?: Record<string, string | null>;
  status?: number;
  statusText?: string;
  contentType?: string | null;
  body?: unknown;
  messages?: unknown[];
}

/** Replaces masked JSON fields by their type, and the origin by a placeholder. */
export function normalize(
  text: string,
  origin: string,
  mask: string[] = [],
  textMask: [string, string][] = [],
): unknown {
  const t = textMask.reduce(
    (acc, [re, by]) => acc.replace(new RegExp(re, "g"), by),
    text.split(origin).join("{origin}").split(new URL(origin).host).join("{host}"),
  );
  let value: unknown;
  try {
    value = JSON.parse(t);
  } catch {
    return t;
  }
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [
          k,
          mask.includes(k) ? `<${x === null ? "null" : typeof x}>` : walk(x),
        ]),
      );
    return v;
  };
  return walk(value);
}

export interface Target {
  origin: string;
  /** ws:// origin of the reference WebSocket server, when the scenario asks for one. */
  wsServer?: string;
  fetch(req: Request): Promise<Response>;
  /** Opens a WebSocket to `url` and returns a minimal client. */
  websocket(
    url: string,
  ): Promise<{ send(m: string): void; next(): Promise<unknown>; close(): void }>;
  /** Stops the runtime and starts it again on the same storage (a `restart` step). */
  restart?(): Promise<void>;
  /** The lines the host printed about the project's config (a scenario's `hostLog`). */
  hostLog?(): string[];
}

/** Runs one scenario against a target and returns the normalized transcript. */
export async function runScenario(target: Target, s: Scenario): Promise<Exchange[]> {
  const out: Exchange[] = [];
  let lastEtag: string | undefined;
  let lastJson: unknown;
  for (const step of s.steps) {
    if ("restart" in step) {
      if (!target.restart) throw new Error("this target cannot restart its runtime");
      await target.restart();
      continue;
    }
    if ("waitMs" in step) {
      await new Promise((r) => setTimeout(r, step.waitMs));
      continue;
    }
    if ("ws" in step) {
      const ws = await target.websocket(`${target.origin.replace(/^http/, "ws")}${step.ws}`);
      const messages: unknown[] = [];
      for (const m of step.send) ws.send(m);
      for (let i = 0; i < step.receive; i++)
        messages.push(normalize(String(await ws.next()), target.origin, s.mask));
      ws.close();
      out.push({ request: `WS ${step.ws} ${JSON.stringify(step.send)}`, messages });
      continue;
    }
    const method = step.method ?? "GET";
    const path = step.path
      .replace("{wsserver}", encodeURIComponent(target.wsServer ?? ""))
      .replace("{httpserver}", encodeURIComponent((target.wsServer ?? "").replace(/^ws/, "http")))
      .replace(/\{prev\.(\w+)\}/g, (_, k) =>
        encodeURIComponent(String((lastJson as Record<string, unknown>)?.[k] ?? "")),
      );
    const reqHeaders = new Headers(step.headers);
    if (step.ifNoneMatchPrevious && lastEtag) reqHeaders.set("if-none-match", lastEtag);
    const req = new Request(`${target.origin}${path}`, {
      redirect: "manual",
      method,
      body: step.body,
      headers: reqHeaders,
    });
    // A browser drops forbidden names (`Sec-Fetch-Mode: navigate`, which a browser itself sends
    // with a navigation) from every Request it builds: kept as a standalone Headers.
    if ([...reqHeaders.keys()].some((k) => !req.headers.has(k)))
      Object.defineProperty(req, "headers", { value: reqHeaders, configurable: true });
    const res = await target.fetch(req);
    lastEtag = res.headers.get("etag") ?? lastEtag;
    const text = await res.clone().text();
    try {
      lastJson = JSON.parse(text);
    } catch {
      lastJson = undefined;
    }
    out.push({
      request: `${method} ${step.path}`,
      ...(s.headers
        ? {
            headers: Object.fromEntries(
              s.headers.map((h) => [h, normalizeHeader(h, res.headers.get(h), target.origin)]),
            ),
          }
        : {}),
      status: res.status,
      ...(s.statusText ? { statusText: res.statusText } : {}),
      contentType: res.headers.get("content-type"),
      body: normalize(await res.text(), target.origin, s.mask, s.textMask),
    });
  }
  if (s.hostLog) {
    if (!target.hostLog) throw new Error("this target does not report its host log");
    out.push({ request: "HOST LOG", messages: target.hostLog() });
  }
  return out;
}

/** Volatile header values (celld's ETag digests, absolute Location) normalized like bodies. */
function normalizeHeader(name: string, value: string | null, origin: string): string | null {
  if (value === null) return null;
  // An asset's ETag is workerd's (`"<hash of path>-<size>-<mtime ns>"`, in hex), compared
  // exactly: the targets give every asset one mtime (asset-times.ts). celld's, and CellB's for a
  // file with no mtime (an older build over HTTP), is the SHA-256 of the bytes: not compared.
  if (name === "etag" && /^(W\/)?"[0-9a-f]{64}"$/.test(value)) return "<etag>";
  return value.split(origin).join("{origin}");
}

/**
 * Documented difference, not hidden: celld (0.6.2–0.6.3) sends NO Content-Type for
 * `new Response("text")`, while the Fetch standard (browsers, Node, workerd) sets
 * "text/plain;charset=UTF-8". Only that exact pair is aligned.
 */
export function alignDocumentedDifferences(ours: Exchange[], theirs: Exchange[]): Exchange[] {
  return ours.map((e, i) =>
    theirs[i]?.contentType === null && e.contentType === "text/plain;charset=UTF-8"
      ? { ...e, contentType: null }
      : e,
  );
}

/**
 * celld answers through an HTTP server, which sets Content-Length on buffered bodies; an
 * in-process runtime has no wire, so the runner adds it the same way.
 */
export async function withContentLength(req: Request, res: Response): Promise<Response> {
  if (res.headers.has("content-length") || [101, 204, 205, 304].includes(res.status)) return res;
  const body = await res.arrayBuffer();
  const headers = new Headers(res.headers);
  headers.set("content-length", String(body.byteLength));
  return new Response(req.method === "HEAD" ? null : body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * Documented browser limitation, not hidden: a Response built in a browser drops Set-Cookie
 * (a forbidden response header), and a ServiceWorker cannot deliver it to a page anyway.
 * Only that header, and only when celld sent one and the browser run has none.
 */
export function alignBrowserDifferences(ours: Exchange[], theirs: Exchange[]): Exchange[] {
  return ours.map((e, i) => {
    const want = theirs[i]?.headers?.["set-cookie"];
    if (!e.headers || want == null || e.headers["set-cookie"] !== null) return e;
    return { ...e, headers: { ...e.headers, "set-cookie": want } };
  });
}
