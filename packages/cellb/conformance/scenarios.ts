import wdProjects from "./workerd-tests/projects.json" with { type: "json" };

/**
 * Request scripts for the celld examples (conformance/celld-examples). The same script runs
 * against celld (recorded into golden/) and against cellb; transcripts must match.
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
  /** Compare what user code logs (celld: `cell_console:` lines of `celld dev --logs`). */
  logs?: boolean;
  /** Regex → replacement applied to each log line (volatile values). */
  logMask?: [string, string][];
  /** Time to wait after the last step before collecting logs (default 1500 ms). */
  settleMs?: number;
  /** Start a reference WebSocket server; `{wsserver}` in paths becomes its ws:// origin. */
  wsServer?: boolean;
  /** Response headers to record (lower case), besides content-type. */
  headers?: string[];
  /** Regex → replacement applied to every response text before parsing (e.g. stack frames). */
  textMask?: [string, string][];
  /** Project directory name when it differs from the scenario name. */
  project?: string;
  /** A recorded celld behaviour cellb does not reproduce yet (tests expect a mismatch). */
  knownGap?: string;
  /**
   * A difference in browsers only (docs/gaps.md): the browser suites expect this scenario to
   * fail there (it turns red if it starts to pass); Node is judged as usual.
   */
  browserGap?: string;
  /** Why workerd (conformance/record-workerd.ts) answers differently from celld's golden. */
  workerdDiffers?: string;
  /**
   * Whose recording cellb must match: celld's (`golden/`, the default), workerd's through
   * Miniflare (`golden-workerd/`, where cellb follows workerd on purpose: stubs by reference),
   * or the real `workerd serve`'s (`golden-workerd-serve/`, record-workerd-serve.ts), for the
   * services cellb runs as workerd does (Workflows: workerd's own engine).
   */
  judge?: "workerd" | "workerd-serve";
  /** Keep each distinct log line once (periodic events whose count depends on timing). */
  uniqueLogs?: boolean;
}

/** The recordings a scenario is compared with: celld's, or workerd's (`judge`). */
export const goldenDir = (name: string) =>
  scenarios[name].judge === "workerd"
    ? "golden-workerd"
    : scenarios[name].judge === "workerd-serve"
      ? "golden-workerd-serve"
      : "golden";

/** Formats console arguments as celld prints them: strings raw, other values as JSON. */
export function formatLog(args: unknown[]): string {
  return args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
}

/** Masks, then sorts log lines (celld gives no ordering guarantee across events). */
export function normalizeLogs(lines: string[], s: Scenario): string[] {
  return lines
    .map((l) =>
      (s.logMask ?? []).reduce((acc, [re, by]) => acc.replace(new RegExp(re, "g"), by), l),
    )
    .filter((l, i, all) => !s.uniqueLogs || all.indexOf(l) === i)
    .sort();
}

const json = { "content-type": "application/json" };

export const scenarios: Record<string, Scenario> = {
  hello: { steps: [{ path: "/" }, { path: "/a/b?x=1" }] },
  webapi: { steps: [{ path: "/p/q?foo=bar&x=1" }] },
  counter: {
    steps: [
      { path: "/increment?name=alpha" },
      { path: "/increment?name=alpha" },
      { path: "/increment?name=beta" },
      { path: "/?name=alpha" },
    ],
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
    knownGap:
      "the uncaught D1_EXEC_ERROR answers celld's `Worker failed: …` (application/json) where workerd serve answers `Internal Server Error` (worker-details)",
  },
  rpc: {
    steps: [
      { path: "/" },
      { method: "POST", path: "/" },
      { method: "POST", path: "/" },
      { path: "/" },
    ],
  },
  router: { steps: [{ path: "/a" }, { path: "/a" }, { path: "/b" }, { path: "/" }] },
  body: {
    steps: [
      { method: "POST", path: "/x", body: JSON.stringify({ n: 2, tag: "two" }), headers: json },
      { method: "PUT", path: "/x", body: JSON.stringify({ n: 3 }), headers: json },
      { method: "DELETE", path: "/x", body: "abcdef" },
      { path: "/y" },
    ],
  },
  async: { steps: [{ path: "/" }, { path: "/" }, { path: "/" }] },
  alarm: {
    steps: [{ path: "/" }, { path: "/arm" }, { path: "/" }, { waitMs: 3500 }, { path: "/" }],
    mask: ["at", "pendingAlarm"],
  },
  wsecho: {
    steps: [
      { path: "/" },
      { ws: "/", send: ["one", "two"], receive: 2 },
      { ws: "/", send: ["three"], receive: 1 },
    ],
  },
  queues: {
    steps: [{ path: "/job-1" }, { path: "/job-2/fail" }],
    mask: ["createdAt"],
    logs: true,
    settleMs: 25_000,
    logMask: [['"createdAt":"[^"]+"', '"createdAt":"<date>"']],
  },
  "dynamic-worker-tails": { steps: [{ path: "/" }, { path: "/again" }], logs: true },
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
  },
  cron: {
    steps: [{ path: "/" }, { waitMs: 65_000 }],
    logs: true,
    uniqueLogs: true,
    logMask: [["cron \\d+", "cron <scheduledTime>"]],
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
  },
  facets: { steps: [{ path: "/" }, { path: "/" }] },
  // conformance/projects (ours): API coverage beyond celld's examples.
  "queues-api": {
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
  },
  "assets-api": {
    steps: [
      { path: "/" },
      { path: "/", ifNoneMatchPrevious: true },
      { path: "/about" },
      { path: "/about.html" },
      { path: "/about/" },
      { path: "/docs" },
      // "/docs/" omitted: celld 0.6.2–0.6.3 does not serve nested index files (a bug; docs/celld-compatibility.md).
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
  },
  "r2-advanced": { steps: [{ path: "/conditional" }, { path: "/multipart" }] },
  "html-rewriter": { steps: [{ path: "/" }] },
  "html-rewriter-async": {
    project: "html-rewriter",
    steps: [{ path: "/async" }],
  },
  "node-compat": { steps: [{ path: "/" }] },
  "assets-force": {
    steps: // "/about/" and "/docs/" omitted: celld 0.6.2–0.6.3 answer 404 for every path ending in "/"
      // except the root (a bug; docs/celld-compatibility.md) — unit-tested against Cloudflare's behaviour instead.
      [
        "/",
        "/index.html",
        "/about",
        "/about.html",
        "/docs",
        "/docs/index.html",
        "/secret.txt",
        "/notes.md",
        "/nope",
      ].map((path) => ({ path })),
    headers: ["location"],
  },
  "assets-drop": {
    steps: // "/about/" and "/docs/" omitted: celld 0.6.2–0.6.3 answer 404 for every path ending in "/"
      // except the root (a bug; docs/celld-compatibility.md) — unit-tested against Cloudflare's behaviour instead.
      [
        "/",
        "/index.html",
        "/about",
        "/about.html",
        "/docs",
        "/docs/index.html",
        "/secret.txt",
        "/notes.md",
        "/nope",
      ].map((path) => ({ path })),
    headers: ["location"],
  },
  "isolation-api": {
    steps: [{ path: "/" }, { path: "/facet" }, { path: "/error" }, { path: "/stream" }],
  },
  "d1-details": {
    steps: [{ path: "/session" }, { path: "/refused" }, { path: "/pitr" }],
    // A D1 bookmark is the time (12 hex digits) and a count.
    textMask: [['"[0-9a-f]{12}-([0-9a-f]{8})"', '"<time>-$1"']],
    judge: "workerd-serve",
    knownGap:
      "/pitr: ctx.storage's bookmark calls are not functions (the Durable Object storage branch adds them)",
  },
  "do-ids": { steps: [{ path: "/" }], mask: ["uniqueId"] },
  "kv-details": { steps: [{ path: "/" }] },
  "storage-details": {
    steps: [{ path: "/kv" }, { path: "/sql" }, { path: "/txn" }, { path: "/alarms" }],
  },
  // sql.ingest() is workerd's only under the `experimental` flag, which the project has not.
  "sql-ingest": { steps: [{ path: "/" }], judge: "workerd-serve" },
  "miniflare2-details": { steps: ["/storage", "/stub"].map((path) => ({ path })) },
  "queues-details": {
    steps: [{ path: "/validate" }, { path: "/send" }, { waitMs: 3500 }, { path: "/log" }],
    mask: ["oldestMessageTimestamp"],
  },
  // etag/version are celld dev-mode store generations; uploaded is a clock reading
  "r2-details": { steps: [{ path: "/" }], mask: ["etag", "httpEtag", "version", "uploaded"] },
  "worker-details": {
    steps: ["/throw", "/not-response", "/rpc", "/cf", "/headers", "/redirect", "/passthrough"].map(
      (path) => ({ path }),
    ),
    headers: ["location", "set-cookie", "x-multi"],
    // stack frames point into each engine's own bundle
    textMask: [[" \\[at [^\\]]*\\]", ""]],
  },
  // Calls and property reads on a stub call's pending result (promise pipelining).
  "worker-details-pipeline": {
    project: "worker-details",
    steps: [{ path: "/pipeline" }],
    judge: "workerd",
  },
  // cloudflare:workers beyond the base classes, and ctx.exports of a class with no binding.
  "workers-module": {
    steps: [{ path: "/names" }, { path: "/exports" }],
    judge: "workerd",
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
    judge: "workerd",
  },
  "ws-details": {
    steps: [
      { ws: "/?tag=red", send: ["hello", "ping", "info"], receive: 3 },
      { path: "/no-upgrade" },
      { path: "/pair" },
    ],
  },
  "kv-values": { steps: [{ path: "/write" }, { path: "/read" }] },
  "alarm-retry": { steps: [{ path: "/arm?in=300" }, { waitMs: 9000 }, { path: "/" }] },
  "r2-api": {
    steps: ["put", "head", "get", "range", "json", "list", "delete"].map((s) => ({
      path: `/${s}`,
    })),
    // celld's ETag (dev mode: a store generation number, "16") is not R2's MD5: compared by type only.
    mask: ["etag", "httpEtag"],
  },
};

// workerd's own Durable Object tests, unchanged (conformance/workerd-tests, generated by
// scripts/vendor-workerd-tests.mjs): GET / runs every `test` export inside the worker and
// answers each one's outcome. Per-project adjustments (knownGap, textMask, …) go here.
// websocket-constructor-test.js exports with a known gap (wd-websocket-constructor-gaps).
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
// worker-loader-test.js exports cellb answers as celld does; the rest is a known gap.
const WL_AGREE = [
  "asyncCodeLoader",
  "codeLoaderException",
  "ctxExports",
  "justLoad",
  "moduleTypes",
  "overrideGlobalOutbound",
  "passEnv",
  "passEnvCaps",
  "regressionDeadIoContextGetCode",
  "startupException",
  "suggestWorkerBundlerForTypeScriptModules",
  "wasmModules",
];
const WL_GAPS = [
  "abortIsolateDynamic",
  "abortIsolateDynamicAnonymous",
  "basics",
  "compatDateFlags",
  "doStubViaEnv",
  "doStubViaProps",
  "doStubViaRpcParam",
  "facetUafRegression",
  "facets",
  "nullGlobalOutbound",
];
const wdOverrides: Record<string, Partial<Scenario>> = {
  // `default` (most of sql-test.js) is split off: celld stops in it (wd-sql-default). testRollbackKvInit
  // reports the alarm time it finds (Date.now() + a year).
  // testCursorClose is split off too (wd-sql-cursor-close).
  "wd-sql": {
    steps: [{ path: "/?skip=default,testCursorClose" }],
    textMask: [["\\b1\\d{12}\\b", "<ms>"]],
  },
  "wd-actor-fetch-rejection": {
    knownGap:
      "no global addEventListener('unhandledrejection') in Node; celld's own assert rethrows its 'rejected: … [at …]' error",
  },
  // js-rpc-streams-cancel-reason-mixed-test.js, its two same-mode cells (statewalker/cellb.dev#282).
  // celld cuts the transferred stream ("disconnected prematurely") before any cancel reason
  // arrives, where workerd delivers it. Neither workerd recorder runs a project with services, so
  // there is no workerd golden to judge by.
  "wd-js-rpc-streams-cancel-reason-enhanced": {
    knownGap:
      "celld disconnects the transferred stream before the cancel reason arrives; cellb delivers the receiver's reason, as workerd does with enhanced_error_serialization",
  },
  "wd-js-rpc-streams-cancel-reason-legacy": {
    knownGap:
      "celld disconnects the transferred stream; cellb delivers the receiver's reason where workerd, without enhanced_error_serialization, gives the generic release error (statewalker/cellb.dev#350)",
  },
  "wd-stub-storage": { judge: "workerd" },
  // wd-rpc-stub-gc-warning and wd-worker-loader-gc call gc(), which workerd's own runs expose
  // (--expose-gc); celld and cellb have none, so both record "ReferenceError: gc is not defined"
  // and agree on that failure: a recorded failure, not a pass. Nothing after the first gc() is
  // checked (statewalker/cellb.dev#282 keeps them open). A gc global would turn them red.
  "wd-als": {
    browserGap:
      "AsyncLocalStorage in a browser carries its stores only through code it can see: a custom thenable loses the store (docs/gaps.md)",
  },
  "wd-websocket-buffered-amount": {
    knownGap:
      "celld's WebSocket has no bufferedAmount (undefined); cellb counts it, as workerd serve does (P73)",
  },
  "wd-actor-cross-context-promise": {
    knownGap:
      "celld fails all three (its actor never sees the resolver); cellb passes two and settles during blockConcurrencyWhile() (statewalker/cellb.dev#339)",
  },
  "wd-websocket-handlers": {
    knownGap:
      "onX attributes: neither defaults to null; celld times out on close and non-callable handlers, cellb drops a handler's position among listeners (statewalker/cellb.dev#337)",
  },
  "wd-websocket-send-before-open": {
    knownGap:
      "with pedantic_wpt, cellb throws InvalidStateError while CONNECTING, as workerd; celld does not throw. Neither throws before accept() (statewalker/cellb.dev#337)",
  },
  "wd-websocket-send-before-open-legacy": {
    knownGap:
      "without pedantic_wpt, workerd throws TypeError while CONNECTING; celld and cellb throw InvalidStateError with other texts (statewalker/cellb.dev#337)",
  },
  "wd-websocket-send-blob": {
    knownGap:
      "neither sends a Blob's bytes: both send '[object Blob]'; cellb counts its 13 characters in bufferedAmount, celld has none (statewalker/cellb.dev#337)",
  },
  "wd-websocket-hibernation": {
    knownGap: "celld fails this test ('got '); cellb passes it, as workerd does",
  },
  "wd-websocket-constructor": { steps: [{ path: `/?skip=${WS_GAPS.join(",")}` }] },
  "wd-worker-loader": { steps: [{ path: `/?skip=${WL_GAPS.join(",")}` }] },
};
// Stubs passed into a loaded Worker (env, props, arguments): workerd passes them, celld refuses.
const WL_STUBS = ["basics", "doStubViaEnv", "doStubViaProps", "doStubViaRpcParam"];
scenarios["wd-worker-loader-stubs"] = {
  project: "wd-worker-loader",
  steps: [
    { path: `/?skip=${[...WL_AGREE, ...WL_GAPS.filter((n) => !WL_STUBS.includes(n))].join(",")}` },
  ],
  judge: "workerd",
};
scenarios["wd-websocket-constructor-gaps"] = {
  project: "wd-websocket-constructor",
  steps: [{ path: `/?skip=${WS_CONSTRUCTOR_OTHERS.join(",")}` }],
  knownGap:
    "the host's own WebSocket and CloseEvent: Node takes 'BLOB' as 'blob', Chromium keeps lone surrogates in a close reason",
};
scenarios["wd-worker-loader-gaps"] = {
  project: "wd-worker-loader",
  steps: [{ path: `/?skip=${WL_AGREE.join(",")}` }],
  knownGap:
    "WorkerCode compatibilityFlags, getDurableObjectClass props, gc(); celld refuses allowExperimental and stub cloning",
};
// sql-test.js at workerd d37a9a3: cursor.close(), and SQLITE_LOCKED while a stepped cursor is open.
scenarios["wd-sql-cursor-close"] = {
  project: "wd-sql",
  steps: [
    {
      path: "/?skip=default,testCursorCloseInOtherDurableObject,testCursorUaf,testMultiStatement,testRollbackKvInit,testSessionsAPIBookmark",
    },
  ],
  // Both refuse the DROP as locked, without SQLITE_LOCKED in the message, so the test's
  // assert.throws(…, /SQLITE_LOCKED/) fails on both: celld's assert rethrows the error, Node's
  // wraps it ("AssertionError: <error> throws /re/"). The SQL outcome is the same.
  textMask: [['AssertionError: (Error: [^"]*?) throws /[^/]*/', "$1"]],
};
scenarios["miniflare2-details-relative-url"] = {
  project: "miniflare2-details",
  steps: [{ path: "/stub-relative" }],
  knownGap:
    "a stub's fetch() of a relative URL: celld passes it to the object and rejects with its stack frames in the message; cellb rejects at the stub, as workerd",
};
scenarios["wd-sql-default"] = {
  project: "wd-sql",
  steps: [
    {
      path: "/?skip=testCursorClose,testCursorUaf,testMultiStatement,testRollbackKvInit,testSessionsAPIBookmark",
    },
  ],
  knownGap:
    "both stop at the same assertion (an ingest syntax error); celld reports it with its own stack frames",
};

// celld's deviations from workerd (conformance/record-workerd.ts); cellb follows celld.
const workerdDiffers: Record<string, string> = {
  "do-ids":
    "ids are keyed per deployment (other hex); celld's invalid-namespace message has no final period",
  "storage-details":
    "celld stores undefined, coerces setAlarm(non-date) to a number and needs no alarm() handler; other SQL error texts",
  "worker-details":
    "celld wraps handler failures in a JSON 'Worker failed' body and accepts non-Response returns",
  "worker-details-rpc-target": "celld refuses an RpcTarget across a stub; workerd passes it",
  "worker-details-pipeline":
    "celld returns a plain Promise from a stub call: no calls or reads on it",
  "isolation-api-pipeline":
    "celld pipelines property reads from a loaded Worker but refuses its RpcTarget results",
  "wd-worker-loader":
    "celld refuses `data` modules and does not point TypeScript sources at worker-bundler",
  "wd-worker-loader-gaps":
    "workerd passes all but facetUafRegression (no gc()); celld refuses allowExperimental and stub cloning",
  "wd-worker-loader-stubs":
    "workerd passes stubs into a loaded Worker; celld refuses to clone them",
  "ws-details": "celld rejects with Error (workerd TypeError) and allows send() before accept()",
  "wd-sql":
    "celld lacks getCurrentBookmark() and keeps an alarm set inside a rolled-back transactionSync()",
  "wd-sql-default":
    "workerd runs it up to gc() (no --expose-gc); celld stops at ingest's syntax-error message",
  "wd-actor-block-concurrency-timer":
    "celld fires a timer set before blockConcurrencyWhile() during it (workerd holds it at the input gate); on workerd the test outlasts the 5 s runner limit",
  "wd-actor-fetch-rejection":
    "workerd reports unhandled stub-fetch rejections; celld never does and wraps the error",
  "miniflare2-details":
    "workerd refuses list({ start, startAfter }), ftp: URLs, non-Response returns and mutating a stub response's headers",
  "miniflare2-details-relative-url":
    "workerd rejects a relative URL at the stub; celld passes it to the object",
  "wd-stub-storage": "workerd stores service and actor stubs; celld refuses to clone them",
  "wd-websocket-hibernation": "workerd passes; celld fails ('got ')",
  "wd-sql-cursor-close":
    "Miniflare's workerd predates cursor.close() (workerd HEAD's test expects it)",
  "wd-websocket-allow-half-open":
    "workerd keeps CLOSING after a half-open close; celld reports CLOSED (cellb follows celld, statewalker/cellb.dev#337)",
  "wd-websocket-handlers":
    "workerd runs the close and non-callable handlers; a handler set by attribute runs first, not at its position",
  "wd-websocket-send-before-open":
    "workerd throws before accept(); Miniflare's workerd predates pedantic_wpt's InvalidStateError",
  "wd-websocket-send-before-open-legacy":
    "workerd throws before accept() and TypeError while CONNECTING; celld throws InvalidStateError",
};
for (const name of wdProjects as string[])
  scenarios[name] = { steps: [{ path: "/" }], ...wdOverrides[name] };
for (const [name, why] of Object.entries(workerdDiffers)) scenarios[name].workerdDiffers = why;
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
    const res = await target.fetch(
      new Request(`${target.origin}${path}`, {
        redirect: "manual",
        method,
        body: step.body,
        headers: reqHeaders,
      }),
    );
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
      contentType: res.headers.get("content-type"),
      body: normalize(await res.text(), target.origin, s.mask, s.textMask),
    });
  }
  return out;
}

/** Volatile header values (ETag digests, absolute Location) normalized like bodies. */
function normalizeHeader(name: string, value: string | null, origin: string): string | null {
  if (value === null) return null;
  if (name === "etag")
    return /^(W\/)?"[0-9a-f]{64}"$/.test(value) ? "<sha256-etag>" : `<etag:${value}>`;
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
