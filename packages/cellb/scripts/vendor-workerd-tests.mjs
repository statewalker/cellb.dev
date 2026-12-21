// Copies workerd's own Durable Object tests, unchanged, into wrangler projects that celld and
// cellb both run (conformance/workerd-tests/<project>/):
//
//   WORKERD_SRC=/path/to/workerd node scripts/vendor-workerd-tests.mjs
//
// Each upstream `*-test.js` is copied byte-identical below one provenance line. Next to it:
//   wrangler.jsonc — hand-translated from the test's `.wd-test` (one entry of WD_TESTS below);
//   index.js       — a runner: GET / with x-wd-runner: 1 calls every `test(ctrl, env, ctx)` export in module order
//                    and answers { exportName: "ok" | "timeout" | "<Error>: <first line>" }
//                    ("AssertionError: <actual> <operator> <expected>" for a failed assertion);
//                    GET /?skip=a,b leaves those exports out (to split off a known gap); every
//                    other request reaches the test module's own default export.
// WD_ONLY=a,b vendors only those projects (the others keep the upstream commit they were vendored
// at, and their recordings); projects.json always lists them all. `services` are the main
// worker's service bindings to its own entrypoints (wrangler `services` to the project itself).
// The output is committed, so tests need no workerd checkout. The scenarios and the celld
// goldens are wired in conformance/scenarios.ts and recorded by conformance/record-celld.ts.
import { execSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const src = process.env.WORKERD_SRC;
if (!src) throw new Error("set WORKERD_SRC to a workerd checkout");
const tests = resolve(src, "src/workerd/api/tests");
const out = resolve(import.meta.dirname, "../conformance/workerd-tests");
const commit = execSync("git rev-parse HEAD", { cwd: src }).toString().trim();
const only = process.env.WD_ONLY ? new Set(process.env.WD_ONLY.split(",")) : undefined;

// Project name (wd-<upstream basename without -test.js>) → how to build it. Only what the
// .wd-test declares for the main worker: tail workers and TEST_TMPDIR disks are workerd's own
// instrumentation, and every Durable Object class gets SQLite storage (celld and cellb
// have no other kind), whatever `durableObjectStorage` says.
const WD_TESTS = {
  "wd-actor-kv": {
    upstream: "actor-kv-test.js",
    durableObjects: { ns: "ActorKvTest" },
    flags: ["experimental", "nodejs_compat"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  // Reached through ctx.exports; the binding only declares the class. The .wd-test also lists
  // `enable_ctx_exports` and `rpc`: defaults at our compatibility_date (since 2025-11-17 and
  // 2024-04-03), which workerd refuses to see listed.
  "wd-sync-kv": {
    upstream: "sync-kv-test.js",
    durableObjects: { MyActor: "MyActor" },
    flags: ["nodejs_compat"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  // One .wd-test, two configurations: the alarm outlives deleteAll() only without the flag.
  "wd-delete-all-deletes-alarm-enabled": {
    upstream: "delete-all-deletes-alarm-test.js",
    durableObjects: { ns: "DurableObjectExample" },
    flags: ["experimental", "nodejs_compat", "delete_all_deletes_alarm"],
    vars: { EXPECT_ALARM_DELETED: "true" },
    workerLoaders: [],
    skip: [],
  },
  "wd-delete-all-deletes-alarm-disabled": {
    upstream: "delete-all-deletes-alarm-test.js",
    durableObjects: { ns: "DurableObjectExample" },
    flags: ["experimental", "nodejs_compat", "delete_all_preserves_alarm"],
    vars: { EXPECT_ALARM_DELETED: "false" },
    workerLoaders: [],
    skip: [],
  },
  "wd-sql-restrict-names": {
    upstream: "sql-restrict-names-test.js",
    durableObjects: { ns: "DurableObjectExample" },
    flags: ["nodejs_compat"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  "wd-actor-alarms": {
    upstream: "actor-alarms-test.js",
    durableObjects: { ns: "DurableObjectExample" },
    flags: ["experimental", "nodejs_compat"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  "wd-actor-alarms-delete": {
    upstream: "actor-alarms-delete-test.js",
    durableObjects: { ns: "DurableObjectExample" },
    flags: ["experimental", "nodejs_compat"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  "wd-actor-alarms-in-memory": {
    upstream: "actor-alarms-in-memory-test.js",
    durableObjects: { clearNs: "AlarmClearObject", updateNs: "AlarmUpdateObject" },
    flags: ["experimental", "nodejs_compat"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  // Also listed in the .wd-test, left out as defaults at our compatibility_date (2022-11-30):
  // streams_enable_constructors, transformstream_enable_standard_constructor.
  "wd-sql": {
    upstream: "sql-test.js",
    durableObjects: { ns: "DurableObjectExample" },
    flags: ["experimental", "nodejs_compat", "disable_fast_jsg_struct"],
    vars: {},
    workerLoaders: [],
    // They shrink the database with setMaxPageCountForTest, a workerd test hook celld refuses.
    skip: [
      "testAutoRollBackOnCriticalError",
      "testCriticalErrorOnTransactionRollback",
      "testCriticalErrorOnTransactionSyncCommit",
      "testCriticalErrorOnTransactionSyncRollback",
    ],
  },
  "wd-actor-block-concurrency-depth": {
    upstream: "actor-block-concurrency-depth-test.js",
    durableObjects: { ns: "DepthTester" },
    flags: ["experimental", "nodejs_compat", "js_rpc"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  "wd-actor-block-concurrency-timer": {
    upstream: "actor-block-concurrency-timer-test.js",
    durableObjects: { ns: "TimerTester" },
    flags: ["experimental", "nodejs_compat", "js_rpc"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  // enable_ctx_exports (in the .wd-test): a default at our compatibility_date.
  "wd-actor-stub": {
    upstream: "actor-stub-test.js",
    durableObjects: { ns: "DurableObjectExample" },
    flags: ["experimental", "nodejs_compat", "js_rpc"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  "wd-actor-fetch-rejection": {
    upstream: "actor-fetch-rejection-test.js",
    durableObjects: { ns: "FailingActor" },
    flags: ["nodejs_compat"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  // Reached through ctx.exports; the binding only declares the class. rpc, enable_ctx_exports
  // and fetcher_no_get_put_delete (in the .wd-test): defaults at our compatibility_date.
  "wd-stub-storage": {
    upstream: "stub-storage-test.js",
    durableObjects: { MyActor: "MyActor" },
    flags: [
      "nodejs_compat",
      "allow_irrevocable_stub_storage",
      "experimental",
      "service_binding_extra_handlers",
    ],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  "wd-websocket-hibernation": {
    upstream: "websocket-hibernation.js",
    durableObjects: { ns: "DurableObjectExample" },
    flags: ["experimental", "nodejs_compat"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  // Opens sockets to wss://example.com/ and closes them before they connect.
  "wd-websocket-constructor": {
    upstream: "websocket-constructor-test.js",
    durableObjects: {},
    flags: [
      "nodejs_compat",
      "websocket_close_reason_byte_limit",
      "pedantic_wpt",
      "websocket_standard_binary_type",
    ],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  // Durable Objects are reached through ctx.exports; the bindings only declare the classes.
  // rpc and enable_ctx_exports (in the .wd-test): defaults at our compatibility_date.
  // Kept at d7eca4b (re-vendor with WD_ONLY leaving it out): from v1.20261217.1 the file
  // imports itself as `'worker'` (its module name in the .wd-test) to shard its cases across
  // Bazel test shards, a name no wrangler project resolves; its cases are unchanged.
  "wd-worker-loader": {
    upstream: "worker-loader-test.js",
    durableObjects: {
      FacetTestActor: "FacetTestActor",
      FacetUafTestActor: "FacetUafTestActor",
      RendezvousActor: "RendezvousActor",
      StubCounter: "StubCounter",
      TailReceiver: "TailReceiver",
    },
    flags: ["nodejs_compat", "experimental"],
    vars: {},
    // wrangler's worker_loaders have no `id`: sharedLoader1/2 and uniqueLoader are plain loaders.
    workerLoaders: ["loader", "sharedLoader1", "sharedLoader2", "uniqueLoader"].map((binding) => ({
      binding,
    })),
    skip: [
      // shared and unique loader ids (sharedLoader1/2 share "shared"): not expressible in wrangler
      "isolateUniqueness",
      // Python Workers (Pyodide)
      "pythonBasics",
      "pythonArbitraryModuleExtensions",
      "pythonImplicitFlagsRespectCompatDate",
      "noMixedJsPythonModules",
      "minimalPythonPackage",
      // Tail Workers fed through the loader
      "tails",
      "doStubAsTail",
      // the test's own globalOutbound (an entrypoint of itself): not expressible in wrangler
      "inheritGlobalOutbound",
    ],
  },
  // statewalker/cellb.dev#282: the next batch. Tail workers (jsrpc-timing, jsrpc-callback-trace,
  // rpc-stub-gc-warning) are workerd's instrumentation, left out as elsewhere.
  // durable-object-offpeak-hint-test.js is not here: celld refuses its offpeak_location_hint flag,
  // and celld judges every scenario.
  "wd-websocket-buffered-amount": {
    upstream: "websocket-buffered-amount-test.js",
    durableObjects: {},
    flags: ["nodejs_compat"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  "wd-sql-resizable-arraybuffer": {
    upstream: "sql-resizable-arraybuffer-test.js",
    durableObjects: { ns: "DurableObjectExample" },
    flags: ["nodejs_compat", "experimental"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  "wd-als": {
    upstream: "als-test.js",
    durableObjects: {},
    flags: ["nodejs_compat"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  // rpc and streams_enable_constructors: defaults at our compatibility_date.
  "wd-jsrpc-timing": {
    upstream: "jsrpc-timing-test.js",
    durableObjects: {},
    flags: ["nodejs_compat", "experimental", "precise_timers"],
    vars: {},
    services: { StreamingService: "StreamingService" },
    workerLoaders: [],
    skip: [],
  },
  "wd-jsrpc-callback-trace": {
    upstream: "jsrpc-callback-trace-test.js",
    durableObjects: {},
    flags: ["nodejs_compat", "experimental"],
    vars: {},
    services: { CallbackService: "CallbackService" },
    workerLoaders: [],
    skip: [],
  },
  "wd-rpc-stub-gc-warning": {
    upstream: "rpc-stub-gc-warning-test.js",
    durableObjects: {},
    flags: ["nodejs_compat", "experimental"],
    vars: {},
    services: { MyService: "MyService" },
    workerLoaders: [],
    skip: [],
  },
  "wd-worker-loader-gc": {
    upstream: "worker-loader-gc-test.js",
    durableObjects: {},
    flags: ["nodejs_compat", "experimental"],
    vars: {},
    workerLoaders: [{ binding: "loader" }],
    skip: [],
  },
  // statewalker/cellb.dev#282, the third batch: the tests the RPC globals and stub.dup() unblock,
  // the WebSocket and SQL ones. `rpc` (in some .wd-tests): a default at our compatibility_date.
  // The .wd-test's four runner/peer cells pair the error serialization modes across scripts. A
  // cellb project is one script with one set of flags, so the two same-mode cells are vendored,
  // the peer being the module's own Peer entrypoint. The JSON flags become text vars ("true", or
  // "" for false: the test only tests their truthiness; celld takes only strings).
  // PEER_MODULE and SELF_MODULE name upstream's modules, which never appear in a cellb stack (the
  // code is one module here), so the test's "no receiver frames" check cannot fail in these cells.
  "wd-js-rpc-streams-cancel-reason-enhanced": {
    upstream: "js-rpc-streams-cancel-reason-mixed-test.js",
    durableObjects: {},
    flags: ["nodejs_compat", "rpc", "streams_enable_constructors", "enhanced_error_serialization"],
    vars: {
      PEER_MODULE: "peer-enhanced",
      PEER_ENHANCED: "true",
      SELF_MODULE: "runner-enhanced",
      SELF_ENHANCED: "true",
    },
    services: { PEER: "Peer" },
    workerLoaders: [],
    skip: [],
  },
  "wd-js-rpc-streams-cancel-reason-legacy": {
    upstream: "js-rpc-streams-cancel-reason-mixed-test.js",
    durableObjects: {},
    flags: ["nodejs_compat", "rpc", "streams_enable_constructors", "legacy_error_serialization"],
    vars: {
      PEER_MODULE: "peer-legacy",
      PEER_ENHANCED: "",
      SELF_MODULE: "runner-legacy",
      SELF_ENHANCED: "",
    },
    services: { PEER: "Peer" },
    workerLoaders: [],
    skip: [],
  },
  "wd-jsrpc-pipelined-trace": {
    upstream: "jsrpc-pipelined-trace-test.js",
    durableObjects: {},
    flags: ["nodejs_compat", "experimental"],
    vars: {},
    services: { CounterService: "CounterService" },
    workerLoaders: [],
    skip: [],
  },
  // The .wd-test's "flag-enabled" worker (its other two check the flag's absence). Its JSON
  // bindings become text vars (celld takes only strings) where the test only tests truthiness.
  "wd-durable-object-offpeak-hint": {
    upstream: "durable-object-offpeak-hint-test.js",
    durableObjects: { ns: "OffpeakHintObject" },
    flags: ["offpeak_location_hint", "nodejs_compat"],
    vars: { offpeakAllowed: "true" },
    workerLoaders: [],
    skip: [],
  },
  "wd-actor-cross-context-promise": {
    upstream: "actor-cross-context-promise-test.js",
    durableObjects: { ns: "TestActor" },
    flags: ["nodejs_compat", "handle_cross_request_promise_resolution"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  "wd-websocket-allow-half-open": {
    upstream: "websocket-allow-half-open-test.js",
    durableObjects: {},
    flags: ["nodejs_compat", "web_socket_auto_reply_to_close"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  "wd-websocket-handlers": {
    upstream: "websocket-handlers-test.js",
    durableObjects: {},
    flags: ["nodejs_compat"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
  // The .wd-test's two workers: with pedantic_wpt, send() before accept() throws.
  "wd-websocket-send-before-open": {
    upstream: "websocket-send-before-open-test.js",
    durableObjects: {},
    flags: ["nodejs_compat", "pedantic_wpt"],
    vars: { pedantic: "true" },
    workerLoaders: [],
    skip: [],
  },
  "wd-websocket-send-before-open-legacy": {
    upstream: "websocket-send-before-open-test.js",
    durableObjects: {},
    flags: ["nodejs_compat"],
    vars: {}, // the .wd-test's `pedantic = false`: left unset, as falsy
    workerLoaders: [],
    skip: [],
  },
  "wd-websocket-send-blob": {
    upstream: "websocket-send-blob-test.js",
    durableObjects: {},
    flags: ["nodejs_compat"],
    vars: {},
    workerLoaders: [],
    skip: [],
  },
};

const runner = (
  upstream,
  skip,
) => `// GENERATED by scripts/vendor-workerd-tests.mjs — runs workerd's test exports inside the worker.
import * as mod from "./${upstream}";
export * from "./${upstream}"; // the Durable Object / entrypoint classes (not \`default\`)
const SKIP = new Set(${JSON.stringify(skip)});
const TIMEOUT_MS = 5_000;
// An assertion is reported by its fields, not its message: each engine's node:assert words
// the same failure differently.
const show = (v) => {
  if (v === null || typeof v !== "object" || v instanceof RegExp || v instanceof Error) return String(v);
  try { return JSON.stringify(v); } catch { return String(v); }
};
const first = (e) =>
  e?.name === "AssertionError" && "operator" in e
    ? \`AssertionError: \${show(e.actual)} \${e.operator} \${show(e.expected)}\`.slice(0, 300)
    : \`\${e?.name ?? "Error"}: \${String(e?.message ?? e).split("\\n")[0].slice(0, 200)}\`;
// The test module's own default export answers every request but the runner's (marked with
// x-wd-runner: 1): a test that calls its own default fetch through a self binding reaches it.
// A default export that is a class (a WorkerEntrypoint) is extended, an object is spread.
async function runTests(request, env, ctx) {
  const asked = new URL(request.url).searchParams.get("skip")?.split(",") ?? [];
  const skip = new Set([...SKIP, ...asked]);
  const out = {};
  for (const name of Object.keys(mod)) {
    if (typeof mod[name]?.test !== "function" || skip.has(name)) continue;
    let timer;
    out[name] = await Promise.race([
      Promise.resolve()
        .then(() => mod[name].test({}, env, ctx))
        .then(() => "ok", first),
      new Promise((r) => (timer = setTimeout(() => r("timeout"), TIMEOUT_MS))),
    ]);
    clearTimeout(timer);
  }
  return Response.json(out);
}
const isRunner = (request) => request.headers.get("x-wd-runner") === "1";
const notRunner = () => new Response("not a test runner request", { status: 404 });
const Own = mod.default;
export default typeof Own === "function"
  ? class extends Own {
      fetch(request) {
        if (isRunner(request)) return runTests(request, this.env, this.ctx);
        return typeof super.fetch === "function" ? super.fetch(request) : notRunner();
      }
    }
  : {
      ...(Own ?? {}),
      fetch(request, env, ctx) {
        if (isRunner(request)) return runTests(request, env, ctx);
        return typeof Own?.fetch === "function" ? Own.fetch(request, env, ctx) : notRunner();
      },
    };
`;

for (const [name, t] of Object.entries(WD_TESTS)) {
  if (only && !only.has(name)) continue;
  const dir = resolve(out, name);
  mkdirSync(dir, { recursive: true });
  const header = `// VENDORED from cloudflare/workerd@${commit} src/workerd/api/tests/${t.upstream} (Apache-2.0). Do not edit.\n`;
  writeFileSync(
    resolve(dir, t.upstream),
    header + readFileSync(resolve(tests, t.upstream), "utf8"),
  );
  const config = {
    name,
    main: "index.js",
    compatibility_date: "2026-01-01",
    compatibility_flags: t.flags,
    ...(Object.keys(t.vars).length ? { vars: t.vars } : {}),
    ...(Object.keys(t.durableObjects).length
      ? {
          durable_objects: {
            bindings: Object.entries(t.durableObjects).map(([b, c]) => ({
              name: b,
              class_name: c,
            })),
          },
          migrations: [
            { tag: "v1", new_sqlite_classes: [...new Set(Object.values(t.durableObjects))] },
          ],
        }
      : {}),
    ...(t.workerLoaders.length ? { worker_loaders: t.workerLoaders } : {}),
    ...(t.services
      ? {
          services: Object.entries(t.services).map(([binding, entrypoint]) => ({
            binding,
            service: name,
            entrypoint,
          })),
        }
      : {}),
  };
  writeFileSync(resolve(dir, "wrangler.jsonc"), `${JSON.stringify(config, null, 2)}\n`);
  writeFileSync(resolve(dir, "index.js"), runner(t.upstream, t.skip));
}
copyFileSync(resolve(src, "LICENSE"), resolve(out, "LICENSE"));
writeFileSync(
  resolve(out, "projects.json"),
  `${JSON.stringify(Object.keys(WD_TESTS).sort(), null, 2)}\n`,
);
console.log(`vendored ${Object.keys(WD_TESTS).length} workerd test(s) from ${commit}`);
