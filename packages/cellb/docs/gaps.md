# Gaps

What CellB does not do yet, or does differently from workerd (and, for existing fleets, from
celld). Each entry starts with what you will see and what to do about it; the details follow.

## Recorded workerd behaviours CellB does not reproduce

Each is a `knownGap` scenario in `conformance/scenarios.ts`: the Node suite expects it to differ
from its judge's recording, workerd's, and turns red when it stops differing
([Conformance](conformance.md)).

| Scenario | Judged by | What differs |
|---|---|---|
| `wd-sql-default` | `workerd serve` | workerd's SQLite is patched to pass JSON subtypes through subqueries and limits compound `SELECT`s to five terms, which `node:sqlite` cannot do (also pinned in `conformance/workerd-serve-differs.ts`). |
| `do-cross-request-promises-executor` | `workerd serve` | `new Promise(executor)`'s resolvers, called from another request, settle at once: Worker code's `Promise` stays the realm's (statewalker/cellb.dev#339; see the input lock below). |
| `headers-text-names` | `workerd serve` | workerd's `Headers` take a name above U+007F, or an empty one; CellB's are built over the host's, which refuse any name that is not a token (also pinned in `conformance/workerd-serve-differs.ts`; see the header entry below). |
| `request-flags-trace` | `workerd serve` | workerd's `Request` takes `TRACE`, which kj knows; the host's `Request`, which CellB's is built on, refuses it as a method the Fetch standard forbids (Node: `'TRACE' HTTP method is unsupported.`; also pinned in `conformance/workerd-serve-differs.ts`; see the `Request` entry below). |
| `node-timers-order` | `workerd serve` | On a Node host `setImmediate` is Node's, run in its event loop's check phase: before the 0 ms timers set before it, where workerd runs it as a 0 ms timer in the order it was set (statewalker/cellb.dev#594; also pinned in `conformance/workerd-serve-differs.ts`; see the `node:timers` entry below). |
| `blob-mime-type-legacy` | `workerd serve` | Without `blob_standard_mime_type` (before 2024-06-03, or with `blob_legacy_mime_type`) a body's Blob has its `Content-Type` as it is on workerd; CellB parses it whatever the project's flags (also pinned in `conformance/workerd-serve-differs.ts`; see the Blob entries below). |
| `blob-string-parts` | `workerd serve` | workerd keeps a lone surrogate in a Blob's string part as WTF-8 (`ED A0 80`) until `blob_string_parts_usvstring`; CellB's Blob is the host's, which makes it U+FFFD (also pinned in `conformance/workerd-serve-differs.ts`; see the Blob entries below). |
| `global-temporal` | `workerd serve` | workerd has `Temporal` from 2026-12-01; Node.js (22 and 24) has none, and CellB adds none: a polyfill is a large dependency (also pinned in `conformance/workerd-serve-differs.ts`; see the `Temporal` entry below). |
| `modules-global-scope-random` | `workerd serve` | At global scope (while the module is evaluated, and in the microtasks queued then), workerd refuses random values: `crypto.getRandomValues()` and `crypto.randomUUID()` throw `Disallowed operation called within global scope. …`, `crypto.subtle.generateKey()` rejects with it. CellB gives them: Worker code has the realm's `crypto`, which does not know its Worker's global scope (statewalker/cellb.dev#569; also pinned in `conformance/workerd-serve-differs.ts`). CellB refuses `fetch()`, `connect()` and the Cache API's I/O there, as workerd does. |
| `modules-global-scope-bindings` | `workerd serve` | At global scope, workerd's `env` (of `cloudflare:workers`) holds the bindings, whose calls throw `Disallowed operation called within global scope. …` (`env.KV.get()`). CellB's `env` holds only the project's `vars` (and `ai`) until its runtime exists, after the module ran, so `env.KV` is undefined there (statewalker/cellb.dev#569; also pinned in `conformance/workerd-serve-differs.ts`). |

`vectordb` is the one scenario celld still judges: its Durable Object's SQL uses sqlite-vec's `vec0`
tables, which celld loads under its `sqlite_vec` flag and workerd has neither.

## Stubs pass by reference, as on workerd, except between nodes

- Functions, `RpcTarget`s and stubs pass by reference through a stub and into or out of a loaded
  Worker's isolate, in its `env`, `props`, arguments and results. celld refuses them; these cases
  are judged against workerd ([Conformance](conformance.md#what-the-workerd-judged-corpus-covers-that-celld-refused)).
- **A parameter's stub the callee keeps without `dup()` stays usable after the call returns**;
  on workerd it is disposed. Call `dup()` on a callback you keep, as workerd requires. Details:
  within one realm, a function or an `RpcTarget` in a call's arguments or result reaches the other
  side as a stub over it, as on workerd: callable, with `dup()` and `[Symbol.dispose]`, its calls
  returning RpcPromises. A stub of an object reports workerd's `RpcStub.prototype`, so capnweb
  passes it on as a stub, and a stub over capnweb's own stub dups and disposes it as workerd does
  since `rpc_params_dup_stubs`.
- **An RpcPromise cannot be called itself.** `stub.getFn()()` fails: await the function first.
  Details: a call on a stub returns an RpcPromise, as on workerd, so `stub.a().b()` and
  `await stub.a().x.y` work before `a()` settles. Across an isolate's port `b` is sent at once; in
  one realm, and to an object on another node, `b` runs once `a()` settles. Only the first call on
  a loaded Worker's entrypoint result is pipelined across the isolate.
- **A stub into an isolate holds its value until released.** `stub[Symbol.dispose]()` or garbage
  collection of the stub releases it; then the value's own `Symbol.dispose` runs. A stub used after
  `Symbol.dispose` rejects with `A stub was used after it was disposed.`
- **Stubs do not cross to another node.** Passing a function, `RpcTarget` or stub to an object
  another tab, worker or peer owns fails with `DataCloneError: Functions, RpcTargets and stubs
  cannot be sent to another node: they pass by reference only within one runtime.` Pass plain
  values instead. Details: such calls go over cells-http or celld's tunnel with V8-serialized
  arguments and results.
- **Stubs do not cross to a fragment on another host.** A service binding whose fragment is
  reached over a link carries structured-cloneable values and one stream per call and per answer;
  a function, an `RpcTarget`, a stub or a `Request` fails with a `DataCloneError` naming the call.
  In one runtime they cross, as on workerd. Workaround: pass plain values where a fragment may
  move to another host.
- **Only `ctx.exports.X({ props })` stubs and class handles, and persistent stubs, can be stored** in Durable Object storage, the Worker's own and those of the Workers it binds
  (as V8 host objects: the export's name and props, after the Worker's name when it is another).
  celld cannot read such a value; other stubs and `RpcTarget`s are refused with `DataCloneError`.
- A fetch into a loaded Worker crosses as HTTP/1.1, so hop-by-hop request headers (`Connection`,
  `TE`, `Keep-Alive`) do not reach it. WebSocket upgrades do: they cross on a channel of their own.

## Firefox and WebKit

`pnpm e2e:firefox` runs the browser suite in Firefox, and `pnpm e2e` stays on Chromium. A
`pnpm e2e:webkit` script exists, but WebKit is not run (see the last item below).
Module ServiceWorkers, OPFS synchronous access handles (the sahpool VFS), Web Locks and module
Dedicated Workers all work in Firefox 157, and the whole suite passes there. What differs
([Running in a browser](browser-host.md#firefox-and-webkit)):

- **Firefox has no `Request.body`, so CellB adds one that reads the whole body.** `createCellRuntime` installs a
  `request.body` that reads the body with `arrayBuffer()` on its first read, so Worker code gets a
  `ReadableStream`, but the whole body is in memory before the first chunk. Firefox stores a
  `ReadableStream` given as a request body as the text `[object ReadableStream]`, so Worker code
  that forwards one (`new Request(url, { body: request.body })`, `fetch(url, { body: … })`) sends
  that text. Use `await request.arrayBuffer()`, or the request itself, as the body.
- **WebKit is not tested, and is not a target for now.** Playwright's WebKit needs the system
  library `libavif16` (`libavif.so.16`), which the test machines do not have.

## Other gaps

- **A loaded Worker without a memory limit can end the process.** Without
  [`limits.memory_mb`](services/dynamic-workers.md#memory-limit), a loaded Worker that fills its
  heap on Node ends alone when Node stops its thread in time; else V8 aborts the whole process
  (`FATAL ERROR: Reached heap limit`), which nothing can catch. workerd's process ends too in that
  case. Set a limit for code that may use all its memory.
- **The memory limit of a loaded Worker is looser than workerd's while code runs.** workerd stops
  code within the limit; CellB checks it at the end of each call, and code that never yields ends at
  about 512 MiB above it (256 MiB for ArrayBuffers and Wasm memories, read from Node.js 22.16 on).
  A single allocation larger than what is left of that (an array of some 70 million numbers) still
  aborts the process; workerd ends the Worker. A browser and Bun apply no limit, and in Chromium a
  Dedicated Worker that fills its heap crashes the page.
- **Errors cross as the Worker's compatibility settings choose, with a few exceptions.** CellB
  follows `enhanced_error_serialization` (on from 2026-04-21; `legacy_error_serialization` turns
  it off) wherever workerd serializes an error: JS RPC (results, arguments, what a callee throws,
  an RpcTarget's calls), what a stub's `fetch()` rejects with, `structuredClone()`, Durable
  Object storage, queue messages, WebSocket
  attachments, Workflows and the cancel reason of a stream sent over RPC
  ([Conformance](conformance.md#errors-as-workerd-serializes-them)). What still differs:
  - A stub made with `new RpcStub(target)` in Worker code passes what its target throws as it is
    (no `remote`, no copy): CellB does not know which Worker made it. A function or an
    `RpcTarget` that reaches a Worker through a call is tunneled as on workerd.
  - Errors sent to a Worker of another fragment, or to an object on another node, travel as
    cells-http encodes them, whatever the flag.
  - A loaded Worker's own `structuredClone()` and `WebSocketPair` attachments serialize errors
    legacy, whatever its `WorkerCode.compatibilityFlags` say (they are its isolate's, or the
    page's in a browser without `isolateScript`); its RPC follows them.
  - In Chromium, a loaded Worker run in the page's own realm (no `isolateScript`) gets the
    browser's `DOMException`, which has no stack, so none crosses with it. The project's code, and
    a loaded Worker in its isolate, get CellB's, which captures one as workerd's does.
  - An `RpcTarget` that a `WorkerEntrypoint` returns to a Durable Object's call marks its errors
    with that object's `durableObjectId`: CellB runs the entrypoint in its caller's context.
  - DOMExceptions an older workerd stored under its former tags (7 and 8) are not read.
- **Hibernation does not wait for timers or requests started outside an event.** An idle object is
  evicted 10 s after its last event (`hibernateAfterMs`), as workerd evicts it, unless an event or
  its `ctx.waitUntil()` work is in flight, a response body is still streaming or a standard
  WebSocket is open. CellB does not
  track a `setTimeout`/`setInterval` or a `fetch()` that an object leaves running after its event
  returns, which Cloudflare waits for before it hibernates an object: such work keeps running on
  the dropped instance, while the next event constructs a new one. Keep such work inside an event
  (await it) or in `ctx.waitUntil()`, or use an alarm. Cloudflare's own idle timeout is longer for an object without
  hibernatable WebSockets; CellB uses one timeout for every object.
- **The browser Worker Loader without `isolateScript` keeps a little per load.** Each load of
  loaded code into the project's own realm registers its globals (its console, `Headers`,
  `Request`, `Response` and `fetch`) and its `import()` table on `globalThis` for its Blob-URL
  modules to read, and they are never freed:
  a browser never unloads a module, so there is no point at which nothing can read them. With
  `isolateScript` (the default of `loadProject`) each loaded Worker has a Dedicated Worker of its
  own, and these go with it.
- **Configuration CellB does not support** is reported in `createProjectRuntime(...).unsupported`,
  instead of being silently ignored: a class migration that does not apply, the storage of a
  deleted class that the host's store cannot delete (a browser's OPFS pool, a bucket;
  [Durable Objects](services/durable-objects.md#class-migrations-apply-once-per-tag-as-on-cloudflare)),
  `durable_objects.bindings[].script_name`, `containers` without an engine or a `cellb.containers`
  image ([Containers](services/containers.md)), service bindings to other scripts outside a
  fragment host (a fragment host binds them, README "Service bindings between fragments"), the
  Workers AI binding (`ai`) when the host adapter names no OpenAI-compatible endpoint for it, the
  Browser Run binding (`browser`) when it names no CDP browser endpoint
  ([Browser Run](services/browser-run.md)), queue
  consumers without a `queue()` handler, cron triggers without a `scheduled()` handler, the
  compatibility flags it does not honour (workerd's names; the
  [compatibility matrix](workerd-matrix.md#compatibility-flags) says what CellB does with each),
  a flag named both ways (`compatibility_flags: mutually contradictory: …`, which workerd
  refuses to start with), a `compatibility_date` workerd refuses (`compatibility_date: <date>
  (workerd refuses it: …)`, below), and the bindings of Cloudflare's services CellB does not
  provide (`hyperdrive`, `vectorize`, `send_email` and others in
  `src/project/host-support.ts`). Browser tabs log it (`cellb: project … shard …: unsupported: …`).
  What CellB runs, but differently from workerd for the project, is in `warnings` beside it
  (logged as `… warning: …` by browser tabs and `cellb serve`): each flag CellB always behaves
  as on that the project's date leaves off but a later date turns on (`compatibility_date:
  <flag> is off until <date>, but CellB behaves as with it on`, below). A host that refuses a
  project with `unsupported` configuration still runs one with warnings. What `workerd serve`
  itself warns about as it starts goes to the host's log (`log`, else `console.warn`) in its
  words, `service <name>: …`: each flag the project names that its date turns on anyway ("The
  compatibility flag nodejs_compat became the default as of 2026-08-04 so does not need to be
  specified anymore."), and the assets service's `_redirects` and `_headers` rules.
- **Most compatibility flags give a new project's behaviour, whatever the date.** CellB compiles
  a project's `compatibility_date` and `compatibility_flags` as workerd does, and honours both
  ways the flags listed as `honoured` in the
  [compatibility matrix](workerd-matrix.md#compatibility-flags): `nodejs_compat` (on from
  2026-08-04, so a new project gets `node:*` without naming it) and what it implies, `nodejs_als`,
  workerd's `navigator` (`global_navigator`, `enable_navigator_language`), the global
  `MessageChannel`, `MessagePort` and Performance classes (`expose_global_message_channel`,
  `enable_global_performance_classes`), WebSockets' `binaryType`, `deleteAll()` and the alarm,
  and the others there. Most other flags gate standard
  behaviour Node and Chromium give anyway, so a project with an older date, or one naming a
  flag's disable name, sees the new behaviour where workerd would give it the old one; the
  matrix says, for each, what a Worker can tell and whether a new project can. `warnings`
  names each such flag (the matrix's `differs` as enabled, its Node.js modules under
  nodejs_compat only) that the project's date leaves off, with the first date that turns it on
  (`(implied by <flag>)` when another flag does, as nodejs_compat implies the Node.js modules):
  about a dozen for a project dated 2026-01-01, and three for a new one (2026-12-17), from flags
  dated after the release. A flag no date turns on (an experimental one, or one workerd has not
  dated yet) is not named: it differs for every project; nor is a project without a date
  (`workerd serve` refuses one). Code loaded by a Worker Loader follows its own
  `compatibilityDate` and `compatibilityFlags` for `nodejs_compat` (on a site, the `node:*`
  modules it imports are those the project's `nodejs_compat` serves), `nodejs_compat_v2`,
  `nodejs_als` (its `node:*` modules: statewalker/cellb.dev#595),
  `enhanced_error_serialization` and the flags its `Request` and `fetch()` read (methods, `cache`,
  `redirect: "error"`, bodies: `requestPolicyOf`)
  ([Dynamic Workers](services/dynamic-workers.md)), and gets the project-wide behaviour for the
  others ([cellb.dev#350](https://github.com/statewalker/cellb.dev/issues/350)).
- **On an in-browser site, `globalThis.navigator` is the browser's.** A site's modules
  (`createProjectSite`) get the Workers globals by their bare names, so `navigator` is workerd's
  but `globalThis.navigator` and `self.navigator` are the realm's `WorkerNavigator`; a bundle
  substitutes both (`compat-dated-global` and `compat-early-global` are `siteGap` scenarios).
  The same holds for `importScripts`: a site's `self.importScripts` is the browser worker's own
  where workerd has none (`import-scripts` and `import-scripts-early-on`), and for the classes a
  project's flags leave out: `globalThis.MessageChannel` and `globalThis.PerformanceMark` on a
  site are the browser's even where workerd has neither (`compat-global-classes-early`,
  `-mid` and `-flags`). A site's bare `process` is bound when its modules load, so an assignment
  to `globalThis.process` changes the realm's and not theirs (`global-process`). Its
  `globalThis.setTimeout` and the other timers are the realm's too, numbers and not gated, where
  its bare ones are workerd's (`global-timers-object`), and so an assignment to
  `globalThis.setTimeout` (as fake timers make) changes the realm's and not what its modules'
  `setTimeout` calls (`global-assign`).
- **The timers return what workerd's return, but `node:timers` is not theirs.** Worker code's
  `setTimeout()` and `setInterval()` return node:timers' `Timeout` objects under
  `enable_nodejs_global_timers` (implied by nodejs_compat from 2026-02-10, so a new project's),
  numbers without it, as workerd's do (statewalker/cellb.dev#582), and either form clears them.
  But a delay past 2³¹−1 ms emits no `TimeoutOverflowWarning` on `process`, and the
  `node:timers` module is Node's own on Node (its timers are Node's objects, which the global
  `clearTimeout()` clears too) and a stub in a browser, where workerd's is the module the global
  timers come from. In a browser `node:util` is the npm util package, whose `promisify.custom` is
  a symbol of its own: `util.promisify(setTimeout)` there calls `setTimeout` with a callback last,
  which a new project's refuses (`global-timers-promisify`, pinned), where workerd's gives
  timers/promises' `setTimeout()`. Code a Worker Loader loads gets a new project's timers on Node
  whatever its own flags, and the realm's own (numbers, not gated) in a browser isolate.
- **`Temporal` is Chromium's, and Node.js has none.** workerd has `Temporal` from 2026-12-01
  (`temporal`; `no_temporal` turns it off). Node.js 22 and 24 have none and CellB adds none (a
  polyfill is a large dependency, statewalker/cellb.dev#584), so a new project lacks it on Node
  (`global-temporal`, pinned). In Chromium Worker code gets Chromium's by the flag, and none
  before it (`global-temporal-early`), but `Date.prototype.toTemporalInstant` stays Chromium's
  whatever the date: a prototype method cannot be left out per bundle.
- **On Node.js 22, `URLPattern` is a polyfill.** workerd has `URLPattern` at every date; Worker
  code gets the host's where it has one (Chromium, Node.js 24), else urlpattern-polyfill's,
  which follows the same standard but words its errors otherwise (`Failed to construct
  'URLPattern': invalid pathname pattern '/a/:'.` where workerd says `Failed to construct
  URLPattern`). The host realm itself gets none.
- **`performance` is the host's.** Worker code's `performance` is Node's or the browser's, with
  its own time origin and all of its methods, whatever the project's flags. workerd's counts from
  the epoch (`timeOrigin` 0, `now()` as `Date.now()`), has only `now()` and `timeOrigin` without
  `enable_global_performance_classes` and `enable_nodejs_perf_hooks_module` (both implied by
  nodejs_compat from 2026-03-17; `mark()`, `measure()`, `getEntries()` and its `EventTarget`
  come with either), and `nodeTiming`, `eventLoopUtilization()`, `markResourceTiming()` and
  `timerify()` only with the latter. The Performance classes themselves follow the flags.
- **On Node, `setImmediate` and `node:timers` are Node's own timers.** What their callbacks throw
  is the Worker's, logged as workerd logs its timers' (statewalker/cellb.dev#594), but they run on
  Node's event loop: `setImmediate` in its check phase, before the 0 ms timers set before it
  (`node-timers-order` above), and none of them waits for a Durable Object's input lock, as
  workerd's do (they are its global timers, which CellB's global `setTimeout` and `setInterval`
  are too: statewalker/cellb.dev#518). In a Durable Object, use the global `setTimeout`.
- **In a browser, nodejs_compat code has no `setImmediate`, and its `node:timers` is not
  workerd's.** workerd gives code under `nodejs_compat_v2` (every project's from 2026-08-04)
  `setImmediate` and `clearImmediate` globals, and `node:timers` runs on the Worker's timers: a
  callback's exception is logged as the Worker's. In a browser bundle (`bundleWorkerForBrowser`)
  and on a site neither global exists (`ReferenceError: setImmediate is not defined`); a bundle's
  `node:timers` throws when used (`node:timers.setTimeout is not available in browsers
  (nodejs_compat)`), and a site's is a browser polyfill over the browser's own timers. Use
  `setTimeout(fn, 0)`, which is workerd's `setImmediate`. On Node both are there, Node's own, their
  callbacks' exceptions the Worker's (statewalker/cellb.dev#594).
- **Code a Worker Loader loads gets Node's own modules on Node, and polyfills in a browser.** Its
  own flags decide which: every `node:*` module (and its bare name, `"path"`) under
  `nodejs_compat`, `node:async_hooks` alone under `nodejs_als`, as on workerd. On Node they are the
  thread's own Node.js modules (its `node:fs` has no `/bundle`, its `node:async_hooks` binds nothing
  to a request); in a browser CellB's polyfills, where a module without one (`node:child_process`)
  fails when it runs (`No such module "node:child_process"`) instead of loading as a stub. On an
  in-browser site, loaded code gets them only when the project has `nodejs_compat`, and a module
  its own flags leave out fails as it is evaluated (`Cannot read properties of undefined`).
- **In a browser, nodejs_compat's `process` has no `getBuiltinModule()`.** On workerd and on
  Node, `process.getBuiltinModule("node:async_hooks")` gives the module code imports (its default
  export, with workerd's `AsyncLocalStorage`: `als-builtin-module`); a browser's `process`
  polyfill has no such method. Import the module instead.
- **In a browser, `nodejs_als` alone brings the rest of nodejs_compat.** workerd gives such a
  project `node:async_hooks` alone; CellB's browser bundles and sites give it every `node:*`
  polyfill and the `Buffer` and `process` globals too (on Node only `node:async_hooks` resolves).
- **On Node, the project's text `vars` do not overwrite `process.env`.** Under nodejs_compat from
  compatibility date 2025-04-01, both hosts fill `process.env` with them, as workerd does
  (`nodejs_compat_populate_process_env` and `nodejs_compat_do_not_populate_process_env` override
  the date; `nodejs_compat_v2` alone does not imply it). A Node host shares its real `process`
  with the Worker, so a variable the host process already set keeps its value there.
- **On Node, `process` is the host's but for its version.** Under nodejs_compat a bundle's
  `process` (the global, `globalThis.process` and `node:process`) reports workerd's Node.js
  version for the project's flags (`v24.22.2` from 2026-11-24, `nodejs_process_version_24`, else
  `v22.23.4`; none before `enable_nodejs_process_v2`), and is the host's real one otherwise:
  `title`, `argv`, `pid`, `arch`, `release`, `execArgv` and the rest are Node's, where workerd's
  say `workerd`, `['workerd']`, `1`, `x64`… In a browser it is CellB's own, with fewer members.
  Code a Worker Loader loads into an isolate reads its thread's real `process`, and a bundle
  built with `cellbHostModule` Node's `node:process`. `"process" in globalThis` and the global's
  property descriptor are the host realm's.
- **`cellb serve` writes a few things on the wire unlike workerd serve.** Its status line says
  `HTTP/1.1` to an HTTP/1.0 client (Node's server writes no other); header names go lowercase, in
  the Headers' order, where workerd keeps the Worker's spelling (`Set-Cookie`); a fetched answer
  the origin sent encoded (`Content-Encoding: gzip`) goes encoded again, chunked, where workerd
  sends the bytes it received with their length (Node's `fetch()` decodes them and keeps no way to
  the bytes; [cellb.dev#544](https://github.com/statewalker/cellb.dev/issues/544)); a FormData
  body is the host's multipart text, with another boundary. Requests a client pipelines after one
  asking for an upgrade other than a WebSocket's (`Upgrade: h2c`) in the same packet go unanswered
  (Node's parser drops them; no client sends them, as the connection might change protocols). A
  celld-format node that leaves keeps its idle connections 500 ms, so that a request already on
  its way is answered ([cellb.dev#222](https://github.com/statewalker/cellb.dev/issues/222));
  workerd's drain closes them at once, as a workerd-format node does. Its drain is bounded by
  `drainMs` (5 s), where workerd waits for its connections as long as they take.
- **A WebSocket refuses what kj-http refuses only on `cellb serve`.** As on workerd, a socket a
  `101` answer gives takes messages of up to 32 MiB from the network (128 MiB with
  `increase_websocket_message_size`): a frame that goes past the limit is closed 1009
  (`Message is too large: <frame> > <room left>`) and fails the Worker's end with workerd's
  `error` event, as are the other frames kj-http refuses by their header, with its reasons. Still
  different: a `new WebSocket(url)` client socket takes messages of any size (workerd: the same
  limit and `error` event); a socket to a Durable Object another node owns takes 32 MiB whatever
  the owner's flag (the front node's end has the default); and `ws` refuses some frames kj-http
  takes, closing 1002 with no reason and failing the end with its own description (`MASK must be
  set`): an unmasked client frame, a close frame of one byte or with a code `ws` deems invalid
  (1004 to 1006, 1015 to 2999, from 5000), and, at their header where kj-http refuses them once
  their payload came, a reserved opcode and RSV1 on a data frame.
- **A request's work is torn down only when its client goes away, and only its timers and
  subrequests.** When the client goes away before the answer is complete, CellB stops waiting for
  the handler and, once the event's `waitUntil()` work is done, cancels its subrequests (a Durable
  Object's or a service's request among them) and clears its timers, as workerd tears down the
  request's IoContext ([#547](https://github.com/statewalker/cellb.dev/issues/547)). workerd also
  tears it down once a complete answer went out and the `waitUntil()` work is done, so a timer or
  a subrequest left pending outside `waitUntil()` after the answer never runs there; in CellB it
  runs on. workerd runs none of the event's code after the teardown, and closes what it opened,
  while CellB stops only those two (`fetch()` and Fetcher calls, timers): the body of a Fetcher
  call that already answered is not stopped by the teardown, where workerd's read never settles;
  a `connect()` socket or a `new WebSocket()` it opened stays open; and a call through another
  binding (KV, R2, D1, a queue, an RPC method of a Durable Object or a service) is not cancelled,
  and what the code waiting on it does then still happens, but for the subrequests and timers it
  starts. A Durable Object another node owns is not told that its caller went away. In a browser this holds where CellB
  can tell the event's context (`core/io-context.ts`); only a streamed answer's timer is checked
  there (`e2e-browser/request-signal.spec.ts`). `request.signal` also aborts when the runtime closes, which workerd has no counterpart
  of.
- **`fetch()` to the network with `encodeResponseBody: "manual"` reads the answer decoded.** On
  workerd its body is the bytes the origin sent, still in their `Content-Encoding`, and a server
  sends them on as they came. Node's and the browser's `fetch()` decode them and keep no way to
  the bytes they received, so CellB's answer reads decoded, as with `"automatic"`. Through a
  Fetcher (a service binding, `ctx.exports`, a Durable Object's stub) the answer is the bytes the
  far side sends, as on workerd
  ([cellb.dev#608](https://github.com/statewalker/cellb.dev/issues/608)).
- **A request's signal follows its Worker's flags only within the project.** A request a Durable
  Object, an entrypoint of `ctx.exports` or a service binding to the project's own entrypoint
  receives gets the signal of its Worker's flags, as on workerd. One another project's entrypoint
  receives (a fragment host's service binding) gets CellB's defaults (`enable_request_signal` on,
  no `request_signal_passthrough`) whatever that project's flags say, and one a Worker Loader's
  code receives in its own isolate never aborts: no abort crosses the isolate's port. In a
  browser, a page's request that its ServiceWorker serves aborts the signal only once the Worker's
  answer has started (a body the Worker streams): Chromium tells a ServiceWorker nothing of a
  request the page gives up on before that (its `FetchEvent`'s `request.signal` never aborts;
  [w3c/ServiceWorker#1544](https://github.com/w3c/ServiceWorker/issues/1544)), so a handler still
  working on it is not told, where workerd aborts the signal (`e2e-browser/request-signal.spec.ts`
  pins it; [cellb.dev#550](https://github.com/statewalker/cellb.dev/issues/550)).
- **`waitUntil` of `cloudflare:workers` also runs in the runtime's background** until `drain()`.
  Called in a stateless event it counts toward that event (its teardown waits for it, as
  `ctx.waitUntil()` does), but since nothing in CellB tears an event down after a complete answer,
  it is otherwise not tied to the event that called it.
- **`node:crypto` in a browser has no signature checks.** `createPublicKey` returns a `KeyObject`
  (type and DER/PEM export), but `verify` and `createVerify` throw, because a synchronous check
  would need a pure-JS implementation. `node:module`'s `require` serves only the built-ins CellB polyfills.
- **Workers AI is an OpenAI-compatible endpoint.** `env.AI.run()` serves text generation and
  embeddings through the host adapter's `ai` endpoint, with Workers AI model ids mapped to its models;
  image, speech and classification models throw. `options.gateway` is ignored, and
  `env.AI.gateway()` throws.
- **The Images binding (`images`) transforms locally, as `wrangler dev` does.** `info()` reads the
  image's header on every host. `input().transform().output()` applies `width`, `height`, `fit`,
  `rotate`, `flip` and `background` with sharp in Node (an optional peer dependency: without it a
  transform rejects with `ImagesError` 9523) and with `OffscreenCanvas` in a browser, which writes
  JPEG, PNG and WebP only. Other transform options are ignored; `draw()`, `text()`, hosted images
  and `rgb`/`rgba` output are refused.
- **`env` and `exports` of `cloudflare:workers` are empty in a Worker loaded into a site
  project's realm.** Every project gets its own. A loaded Worker gets its own too (its
  `WorkerCode.env` and stubs of its own entrypoints) on Node, in a browser bundle's realm, and in
  an isolate (`isolateScript`). On an in-browser site without `isolateScript`, the project and its
  loaded Workers share the realm's module registry. Its `cloudflare:workers` entry then answers
  according to the module that asks: it finds a loaded Worker's proxy (a module under
  `<site>loaded/`) on the stack and gives that code empty objects, and anything else that reads
  the entry gets the project's.
- **An `RpcStub` sent over RPC keeps its sender's handle.** `new RpcStub(target)`, `dup()`,
  `[Symbol.dispose]()` and `instanceof RpcStub`, `RpcPromise`, `RpcProperty` and `ServiceStub`
  behave as on workerd, but within one realm passing a stub in a call does not move its ownership:
  on workerd the sender's handle is disposed and the receiver holds the target; on CellB both stay
  usable. To a loaded Worker's isolate, the stub moves as on workerd.
- **`tracing` of `cloudflare:workers` records nothing.** `tracing.enterSpan()`,
  `startActiveSpan()` and `withActiveSpan()` run their callback with its arguments and return its
  result, as on workerd, but a span is not kept anywhere: CellB has no tracing backend.
- **Persistent stubs of facets cannot be stored.** `ctx.restore(params)` works in any Durable
  Object with a `[restore](params)` method, and the stub can be stored when its object is reached
  by class and id through `ctx.exports` (a top-level object). A facet's persistent stub works
  while it is live, but storing it fails with `DataCloneError`, since nothing reopens a facet by
  name. A persistent stub does not cross to another node or into a loaded Worker's isolate.
- **A tab checks only what it can tell without DNS.** Worker code reaches public addresses only,
  as on `workerd serve` with a wrangler configuration (`global_fetch_strictly_public` is the
  default, accepted and changing nothing): `fetch()`, `connect()` and `new WebSocket(url)` to a
  loopback, private, link-local or CGNAT address fail with workerd's errors, on Node after DNS
  (a name resolving to `10.0.0.5` is refused, and a redirect is checked where it leads). A
  browser cannot resolve names, so a tab refuses IP literals and `localhost` (`*.localhost`) and
  lets other names through to the browser's own network, which may reach the LAN. A refused
  `new WebSocket(url)` to a *name* resolving to a private address on Node fails with undici's
  error event, not workerd's `internal error`. The host opens private addresses with `network:
  { allow: ["public", "private"] }` (`PRIVATE_NETWORK`, `cellb serve --allow-private-network`),
  workerd's `network = (allow = ["public", "private"])`; wrangler.jsonc cannot.
- **`version_metadata` names each load.** Every load of a project is a deploy of its own: a new
  random version `id`, the load time as `timestamp`, and an empty `tag`.
- **`cloudflare:sockets` only loads.** Code that imports it loads; `connect()` to an address the
  network refuses gives workerd's refused socket (`opened` rejects with "proxy request failed,
  cannot connect to the specified address", to port 80 or 443 with workerd's hint to use
  fetch(); its `protocol` is "tcp" from 2026-12-16, by udp_ingress), and any other `connect()`
  throws ("cloudflare:sockets is not supported by cellb"): CellB opens no raw TCP sockets from
  Worker code, and has no `connect()` handler. The in-browser `bundleCompiler` does not resolve
  `cloudflare:sockets` (`cellb build` and `siteCompiler` do).
- **Projects sharing a realm share its `globalThis.Cloudflare`.** Each project has workerd's
  `Cloudflare` of its own: an instance of workerd's class (`Illegal constructor`,
  `[object Cloudflare]` from 2024-09-26, `set_tostring_tag`) whose `compatibilityFlags` is
  workerd's object (every enable flag of workerd's schema, experimental ones too, in its field
  order, `true` or `false` as the project's date and flags compile, frozen, with no prototype),
  so a new project reads `nodejs_compat: true` without naming it. A bundle gives the project's
  to its code by name and as `globalThis.Cloudflare` and `self.Cloudflare`, and a site's modules
  get it by name, as for `navigator`; but where projects share a realm (a fragment host, a
  browser shard, an in-browser site), code reading the realm's `globalThis.Cloudflare` outside a
  bundle sees the last-loaded project's. Code a Worker Loader loads gets one of its own date and
  flags by name, on every host; in an isolate (a worker thread on Node, a Dedicated Worker in a
  browser) it is that realm's `globalThis.Cloudflare` too, but where loaded code shares its
  loader's realm (`isolateScript` unset in a browser, a site without isolates),
  `globalThis.Cloudflare` read as a property is its loader's.
- **On Node, `self` is the bundle's, not a property of the realm.** As on workerd, Worker code's
  `self` is its global object (`self === globalThis`, `self.self` and `globalThis.self` too):
  a bundle gives it by name, in every module, a Worker Loader's isolate as well. Node's realm
  itself has none, so that the host's own code does not take Node for a browser: `"self" in
  globalThis` is false there (true on workerd), and code that reads `self` outside the bundle's
  modules (`eval("self")`, `new Function`) finds none. `self` and the timers are one writable
  property each, as on workerd's global object: an assignment by name or through
  `globalThis`/`self` is what the other forms read (`global-assign`), and it stays the bundle's,
  never the realm's; but `Object.getOwnPropertyDescriptor(globalThis, "setTimeout")`,
  `globalThis["set" + "Timeout"]` and `const { setTimeout } = globalThis` read the realm's.
- **`import.meta` is that of workerd serve's one module.** workerd serve bundles a project into
  one module, `index.js`, so CellB gives every module of a project what that module sees: from
  2026-11-17 (`new_module_registry`) `main` true, `url` `file:///bundle/index.js`, `filename`
  `/bundle/index.js`, `dirname` `/bundle` and workerd's `resolve()` (against that URL; a bare
  Node.js built-in as `node:<name>` under nodejs_compat_v2; workerd's errors), before it an empty
  object with no prototype, on Node, in browser bundles and on sites (each host reshapes the
  module's own `import.meta`). So a library reading the file it was loaded from through
  `import.meta` finds `/bundle`, and before 2026-11-17 `createRequire(import.meta.url)` throws
  workerd's `ERR_INVALID_ARG_VALUE` TypeError: `node:module`'s `createRequire()` takes what
  workerd's takes, a `file:` URL or an absolute path (CellB's own `require` for nodejs_compat
  bundles is made before). The `require()` it makes is workerd's, by the project's flags, on
  Node, in browser bundles and on sites: it finds that one module and the built-in modules
  workerd registers (the bundle's own instance of each it imports), with workerd's errors and
  values. Code a Worker Loader loads, and a bundle for a browser realm that
  `bundleWorkerForBrowser` did not build, keep the host's: Node's on Node (a Node.js built-in's
  CommonJS object), the polyfills in a browser, bare names whatever `nodejs_compat_v2`, the
  host's not-found errors. Code a Worker Loader loads is not bundled
  by workerd: each of its modules has its own `import.meta`, as on workerd, at
  `file:///bundle/<module name>` with `main` true for its main module alone, by the loaded code's
  own date and flags, on every host.
- **A dynamic `import()` left to run time finds what workerd's finds, but for a few modules.** A
  computed specifier resolves as in workerd serve's one module `index.js`, by the project's
  flags, on Node, in browser bundles and on sites: the bundle itself (`./index.js`), a built-in
  module workerd registers (the bundle's own instance of one it also imports), else workerd's
  error (`Module not found: <URL>`, `No such module "<path>".` before 2026-11-17); code a Worker
  Loader loads, against its own modules. A built-in workerd has and the host lacks rejects with
  the host's error (Node's, or `<specifier> is not available in browsers`). Not routed (the
  host's `import()` answers): the CommonJS modules of a site, a bundle for a browser realm that
  `bundleWorkerForBrowser` did not build, and in a Node isolate an `import()` in code built with
  `Function` of anything but the loaded modules.
- **`cloudflare:email` only loads.** It exists so code that imports it at top level (the Agents SDK)
  starts, on Node and in browser bundles. Building an `EmailMessage` throws `cloudflare:email is
  not supported by cellb`. An in-browser site provides the module too.
- **`node:fs` and `node:os` in a browser have no host behind them.** With nodejs_compat a browser
  bundle gets `node:fs` whose calls fail with `ENOENT` (`existsSync` is false) and `node:os` with
  fixed answers (`EOL` is `"\n"`, no CPUs, no memory; `constants` are Linux's), so that libraries that probe for files can
  load. The one directory there is workerd's read-only `/bundle` (below).
- **`node:zlib` in a browser has no Brotli or Zstandard.** Under nodejs_compat a browser bundle gets
  zlib, gzip and raw deflate, one-shot and as streams, with Node.js's errors and `bytesWritten`.
  The Brotli and Zstandard functions throw when called, and the streams have no `params()`.
- **`/bundle` in `node:fs` holds the bundle's non-JS modules only.** Under nodejs_compat, as on
  workerd, Worker code reads its modules from `/bundle`: each `.wasm`, Text or Data file the
  bundle imports, named as wrangler uploads it (`<sha1 of its bytes>-<file name>`), on Node and in
  browser bundles. A file is listed once its module has been evaluated (all of them, unless a
  dynamic `import()` delays one), and the JavaScript modules are not there: CellB bundles them
  into one. On Node, every other path is the host's real file system.
  Other Node.js modules without a browser polyfill (`node:child_process`, `node:readline`, …) load
  as stubs whose exports throw when called, as wrangler's nodejs_compat stubs do on Cloudflare.
- **`AsyncLocalStorage` in a browser loses its store in a few places.** After an `await` in a
  site's async generator or in a site's async function that uses `super` or `new.target`, or at
  top level, code runs with no store; so do event listeners (`addEventListener`, MessagePort
  `onmessage`, on Node too) and the callbacks of a custom thenable (an object with its own `then`,
  which is why workerd's `wd-als` test fails in a browser). Read the store before such points and pass it on.
  Details: the `node:async_hooks` polyfill carries stores through `Promise.prototype.then`, timers
  and `queueMicrotask`, and with nodejs_compat `await` is lowered to generators
  (`bundleWorkerForBrowser` with esbuild, `createProjectSite` with `lowerAwait`), so most code
  behaves as on Node. In a browser with TC39 AsyncContext (not shipped by any browser yet), the
  polyfill uses `AsyncContext.Variable` and `Snapshot`, and nothing is lowered. On every host,
  as on workerd, `enterWith()` and `disable()` throw and `exit()` runs with no store.
- **A function `AsyncLocalStorage` binds to a request runs where CellB cannot tell the request.**
  With `bind_asynclocalstorage_snapshot_to_request`, workerd throws when such a function runs
  outside the request that made it; CellB lets it run where it does not know the request, and in a
  few places runs code in another request than workerd does.
  Code a Worker Loader loads into a browser realm without an isolate binds by its own flag to
  the request of the Worker that calls it, where workerd gives each call a request of its own (in
  an isolate, and on Node, each call is one); in a browser, code a Worker Loader is sent as
  modules (not lowered) binds only what it binds before its first `await`, and what it calls
  after one runs anywhere.
  The other way, a `MessagePort`'s listeners run in the request that made the port, where workerd
  runs them in the request that posted the message: a function the poster bound throws there, and
  one the port's maker bound runs. A call into a Worker's entrypoints (`ctx.exports`, a service
  binding to itself or to another project) is a request of the callee's own, as on workerd, but
  it still sees its caller's `AsyncLocalStorage` stores, where workerd's callee starts with none.
  Details: the functions check CellB's I/O context (`core/io-context.ts`), which follows async
  context (Node's `AsyncLocalStorage`, a browser's AsyncContext, else the `node:async_hooks`
  polyfill's frames).
- **In a browser bundle, a nodejs_compat project's async generator functions are plain
  functions.** To carry AsyncLocalStorage stores through their awaits, `bundleWorkerForBrowser`
  (and `bundleCompiler`) has esbuild lower them. Their objects are AsyncGenerators, as on workerd
  (`[object AsyncGenerator]`, `AsyncGenerator.prototype`'s methods), but the function is a plain
  one (`Object.prototype.toString` gives `[object Function]`, `String()` its lowered source), and
  its objects' prototype is one that every lowered generator's objects share, not the function's
  `prototype` (`gen instanceof g` is false). In such a realm `AsyncGenerator.prototype`'s `next`,
  `return` and `throw` are CellB's (they run a lowered generator's body, and are the native ones
  for any other). A site (`createProjectSite`) and Node keep them native.
- **An object's events start in the async context the runtime was made in.** The callee (and its
  constructor) does not see the caller's `AsyncLocalStorage` stores, as on Cloudflare, but it does
  see the stores that were current when `createCellRuntime` ran, where Cloudflare has none. A host
  adapter can use this to scope a whole runtime. Details: on Node this needs
  `process.getBuiltinModule` (Node 22.3 and later); in a browser it goes through CellB's
  `node:async_hooks` polyfill.
- **A browser runtime is one thread, and OPFS writes take most of its time.** Busy cells slow each
  other down, and a burst of new cells can fail with `SAH pool is full`. Spread the project over
  several workers with `startProjectShards` (or over the tabs, with `joinProjectShards`). Details:
  each commit's SQLite I/O is synchronous on the worker's thread; an OPFS write costs about 0.75 ms
  whatever its size, about 80% of the worker's time, and a Flue conversation turn makes 21 commits.
  32 Flue conversations take 16 s on one worker and 11 s on four, since workers writing OPFS at
  once slow each other down. Opening a cell reserves room in the OPFS pool first and the pool grows
  in the background, but a database or journal SQLite creates mid-event can outrun it.
- **Under a Content Security Policy without `'unsafe-eval'`, CommonJS runs in strict mode.**
  workerd runs a Worker Loader's `commonJsModule` as a sloppy-mode function, which only `new
  Function` builds from source. In a page whose policy forbids that, CellB makes the module's code
  the body of a strict-mode function: a module strict mode cannot parse (`with`, an octal literal)
  throws `EvalError` saying so, and one relying on sloppy mode at run time behaves as in strict
  mode ([browser-host.md](browser-host.md)): assigning to the namespace `require()` gives for an
  ES module throws `TypeError: Cannot assign to property`, where workerd leaves it unchanged
  (`wd-loader-require` on cellb.dev's example pages, whose policy is the site kit's). A module
  worker has no other way to run sloppy-mode code: `importScripts` exists only in classic
  workers, and `import()` of a Blob URL is always strict.
- **A class that extends the `WebSocket` global gets a host socket, not an instance of itself.**
  `new WebSocket(url)` returns the host's own client socket. Wrap the socket instead of extending
  the class. Details: the global is workerd's, built over the host's: its prototype is the
  server-side socket's (`serializeAttachment`, `deserializeAttachment`), it has the
  `READY_STATE_*` statics, and `instanceof` covers both ends of a `WebSocketPair` and client
  sockets. The `Request` global carries `Upgrade`, `Sec-WebSocket-*`, `Cookie`,
  `Content-Length` and `Transfer-Encoding` into copies of a request, which a browser's
  `new Request()` drops.
- **A listener's exception is reported with less detail than workerd gives.** CellB reports and
  propagates listener exceptions as workerd does by `spec_compliant_dispatch_exceptions`
  ([Workers](services/workers.md#a-worker-gets-the-answers-workerd-serve-gives)), except: the
  `error` ErrorEvent's `filename`, `lineno` and `colno` are `""` and 0, where workerd's are the
  place in the one module `workerd serve` bundles (`file:///bundle/index.js`, its lines after the
  `require` banner it has esbuild add), which CellB's own bundles do not reproduce. A WebSocket
  its listener fails is errored out as on workerd (an `error` event, CLOSED, no `close` event,
  its connection dropped), except a browser's `new WebSocket(url)` client socket, whose
  connection the browser cannot drop: CellB closes it with a close frame, which its server sees
  as 1005, not 1006. `cellb serve` passes each close of a Worker's WebSocket as `workerd serve`
  does, but for a code RFC 6455 reserves (1016–2999), which workerd sends and a client then
  fails on, and which `ws` cannot send: the connection is dropped instead; and the Worker's end
  gets its close's reply from CellB at once, not from the client. `fetch()` with
  `Upgrade: websocket` to the internet fails on Node (`TypeError: fetch failed`), where workerd
  answers with the server's `101` and its socket. Code a Worker Loader loads follows its own date
  and flags, as on workerd, where it runs in an isolate and, on Node, in the project's realm; in
  a browser realm that runs it without an isolate (no `isolateScript`) its listeners' exceptions
  are its loader's, at the realm's global, and so are those of a Durable Object class it
  exports, on every host.
- **An event target's `on<type>` property is workerd's, but for a browser's own attributes and
  Node's order.** As on workerd, the `on<type>` property of any event target (`target.onfoo = fn`
  before `dispatchEvent(new Event("foo"))`, the global's `globalThis.onfoo`) is called: read
  before the listeners run, after the capturing ones and before the others, with the global as
  `this`; the standard attributes (a WebSocket's, an AbortSignal's, a MessagePort's) keep their
  place among the listeners. Except: in a browser realm the global's own attributes (`onerror`,
  `onunhandledrejection`, `onmessage`, …) are the browser's, in their place, and `onerror` is
  called with five arguments for an `error` event (scenario `dispatch-handlers-onerror`); on Node
  capturing listeners run in the order they were added, among the others, where workerd and a
  browser run them first, so one added after a listener that does not capture runs after the
  `on<type>` handler too; and where projects share a realm (Node's process, a browser realm that
  holds several), the global's `on<type>` properties are the realm's global object's, which
  every project there calls.
- **A listener that returns a value is warned about only on Node, in the inspector.** workerd
  warns once per event target when a listener returns anything but `undefined` or a boolean
  (`An event handler returned a promise that will be ignored…`), in its inspector's console and
  under `workerd --verbose` alone. On Node CellB sends the same warning to the process's
  inspector (or the thread's of a loaded Worker): a DevTools attached to `node --inspect` shows
  it, nothing is printed. `cellb serve` has no `--verbose` that prints it, and in a browser
  nothing is said.
- **workerd's Worker Loader test `inheritGlobalOutbound` is not run.** Nothing to do:
  `WorkerCode.globalOutbound` works (`null` blocks `fetch`, a Fetcher redirects it, in the
  project's realm and in an isolate). Details: the test needs the test Worker's own
  `globalOutbound`, a `.wd-test` setting with no wrangler equivalent, so on celld and CellB it
  would fetch `https://example.com` for real.
- **An OPFS fleet bucket has one writer at a time.** Its conditional writes are checked first and
  written afterwards, so two tabs using it at once can both win.
- **`Set-Cookie` cannot reach a page** through a ServiceWorker, and a browser `Response` drops it.
- **Header values and status texts hold any text, with three limits.** As on workerd, Worker
  code's `Headers`, `Request` and `Response` keep a header value as the UTF-8 of its text and give
  the text back, and a status text may hold any text but a control character other than a tab
  ([cellb.dev#530](https://github.com/statewalker/cellb.dev/issues/530); the conformance project
  `headers-text`). Where CellB differs:
  - A header name above U+007F, or an empty one, is refused (`TypeError: Invalid header name.`),
    where workerd takes it (the scenario `headers-text-names`): its `get`, `has`, `set` and
    `delete` find it, its entries sort by its bytes, and it crosses a Fetcher; a name of code
    points up to U+00FF is held as one byte each, which iterating reads back as UTF-8 (`é` as
    U+FFFD, `aé` as `a` and U+FFFD), any other as its UTF-8 (`€` stays). No host's `Headers` can
    hold such a name, nor can Node's HTTP server or `fetch()` send one: holding it would take a
    `Headers` of CellB's own, carried by every copy that reads a host's bytes.
  - A DEL in a status text stays in what Worker code reads, but the reason phrase sent drops it;
    and a header value holding a control character Headers take (U+0001 to U+001F but a tab, LF
    or CR, and DEL) fails the response where it leaves on Node: Node's HTTP server and an
    isolate's port refuse it. workerd sends both.
  - Code an isolate builds with `Function` or `eval` keeps the realm's own `Headers`, `Request`,
    `Response` and `fetch`, which hold one byte per character and refuse a character above
    U+00FF, and whose `Response` takes no `encodeBody`. So does, in a browser, a module of code a
    Worker Loader loads from Blob URLs (a runtime without a site) whose text may declare one of
    those names (after `var`, `let`, `const`, `class` or `function`, or in an import, even in a
    nested scope or a string): where its own declaration does not reach, it reads the realm's.
    A project's own code, and the other code a Worker Loader loads, have workerd's.
- **A `FormData`'s text with a lone surrogate is sent as U+FFFD.** As on workerd, a text body of
  a `Request` or a `Response` (a string, a String object, an object's text) holds a lone surrogate
  as its own three bytes (WTF-8: `ED A0 80` for U+D800), with a text's content type, and so do its
  copies and clones, what a Fetcher sends and the global `fetch()`
  ([cellb.dev#568](https://github.com/statewalker/cellb.dev/issues/568); the scenario
  `request-text-bytes`). A `FormData`'s names, values and file names are the host's, which holds
  them as well-formed text: in its multipart bytes a lone surrogate is U+FFFD (`EF BF BD`), where
  workerd writes it as WTF-8. A `Blob`'s string parts are the host's too
  (`blob_string_parts_usvstring` in the [matrix](workerd-matrix.md), which workerd turns on from
  2027-01-26).
- **In a browser, a Worker's global `fetch()` follows the redirects of a request that arrived.**
  On workerd a request the Worker received (and a copy of it, `new Request(url, request)`) has
  `redirect: "manual"`, which CellB's Worker code reads too; passed to the global `fetch()`, a
  redirect the origin answers is handed back, as it is on Node. A browser's `fetch()` follows it:
  its `"manual"` gives an opaque redirect (status 0), not the redirect. A Fetcher follows
  workerd's rules on both hosts ([Workers](services/workers.md)).
- **A `Request` refuses `TRACE`.** As on workerd, a project's `Request` takes the methods kj knows
  and reads `cache` by the project's compatibility date and flags
  ([cellb.dev#274](https://github.com/statewalker/cellb.dev/issues/274); the conformance projects
  `request-flags*`). Where CellB differs:
  - `TRACE` (in any case) is refused with the host's TypeError (Node: `'TRACE' HTTP method is
    unsupported.`), by `new Request()`, `fetch()` and every Fetcher: the host's `Request`, which
    CellB's is built on, refuses the methods the Fetch standard forbids. workerd takes it
    (`request-flags-trace`, pinned).
  - In a project dated before 2024-11-11 (without `cache_option_enabled`), a request Worker code
    makes declares no `cache`, as on workerd, but one it receives (its fetch handler's, a Durable
    Object's) has the getter, giving `undefined`: `"cache" in request` is true.
  - A body's stream sent into a Worker Loader's isolate (a request the loader's code makes of
    the loaded Worker) crosses its port through a pump of its own: a buffer goes as its bytes
    and a string as its UTF-8, as workerd sends them, but a value neither bytes nor text goes as
    bytes of its own (a number n as n zero bytes, another value as none), where workerd's pump
    fails the body or skips the value. Elsewhere a body's values are read and sent as workerd
    does ([cellb.dev#589](https://github.com/statewalker/cellb.dev/issues/589); the scenarios
    `request-chunks`, `request-chunks-shared` and `cache-api-chunks`). `request-chunks-shared`
    (a view of a SharedArrayBuffer) is pinned in Chromium: the browser specs' pages are not
    cross-origin isolated, so they have no SharedArrayBuffer.
  - In Chromium, the global `fetch()` streams a request body (a stream, or an iterable read as
    one) only over HTTP/2; over HTTP/1.1 the browser refuses it, where workerd sends it chunked.
    A Fetcher's (`ctx.exports`, a binding, a stub) takes it in any browser.
- **A compatibility date in the future is taken.** `workerd serve` refuses to start a Worker dated
  after today (UTC), `Can't set compatibility date in the future: "<date>". Today's date (UTC) is
  "<today>".`, or after its binary's newest date, `This Worker requires compatibility date
  "<date>", but the newest date supported by this server binary is "2026-12-31".` (workerd
  1.20261217.1; both lines for a date past both), or with one it cannot parse, `Invalid
  compatibility date: <date>`. CellB runs such a project, each flag on by its date (today by the
  host's clock), and names the date in its `unsupported` with workerd's words. A date after
  workerd's release (2026-12-17) that is not in the future, as 2026-12-22,
  `fetch_redirect_error`'s, runs on both alike.
- **A project dated before 2024-06-03 resolves a redirect's `Location` as the URL standard does.**
  workerd's Fetcher (and its `Request` constructor) reads URLs with kj's own parser there
  (`fetch_legacy_url`); CellB always reads them as the URL standard, as workerd does from that
  date (`fetch_standard_url`).
- **Code a Worker Loader loads into its loader's realm reads its own flags only in its `env`'s
  Fetchers.** workerd's Fetcher builds the request and follows its redirects under the calling
  isolate's compatibility date and flags (`fetch_redirect_error`,
  `strip_authorization_on_cross_origin_redirect`, methods, `cache`). A loaded Worker in an isolate
  of its own (`cellb serve`, a site, a browser host with an isolate script) does the same for
  every Fetcher it calls. Loaded into its loader's realm (a host without `isolatedModules`, a
  browser without an isolate script), only the Fetchers at the top of its `env` and its own
  `ctx.exports` do: one a call returns it, or one inside an object of its `env`, follows its
  loader's flags.
- **A branch of a body's `tee()` is sent chunked.** workerd knows the length of each branch of a
  stream whose length it knows (a Blob's, a body of bytes or text) and frames it with its
  `content-length` (a Worker's answer of `new Blob(["teeing\n"]).stream().tee()[0]` is sent with
  `Content-Length: 7`); CellB knows a body's length by its stream, and a branch is a stream the
  host's `tee()` makes, so it crosses a Fetcher and leaves on the wire as `transfer-encoding:
  chunked`.
- **A body's Blob has workerd's parsed type whatever the project's flags.** `blob()` of a
  `Request` or a `Response` gives the type workerd's gives with `blob_standard_mime_type` (on from
  2024-06-03): the `Content-Type` parsed and serialized as workerd's MimeType does, its parameter
  values in their case (`text/plain;charset=UTF-8`), where the host's Blob lower-cases it whole.
  The type is a property of the Blob's own where the host's would differ, so a Blob made from it
  (`new Response(blob)`, `structuredClone(blob)`) has the host's. Without the flag workerd gives
  the `Content-Type` as it is, for every body the Worker reads; CellB parses it in every project:
  the requests and responses a Worker receives are a new project's, whose flags they read
  (`blob-mime-type-legacy`, pinned).
- **A Blob's string parts are converted as USVString.** Worker code's `Blob` and `File` are the
  host's, which make a lone surrogate U+FFFD (`EF BF BD`), as workerd does with
  `blob_string_parts_usvstring` (on from 2027-01-26); before it workerd keeps it as WTF-8
  (`ED A0 80`; `blob-string-parts`, pinned). Classes of CellB's own would convert it as workerd
  does, but would not be the class of the Blobs a body's `blob()`, `slice()` or
  `structuredClone()` makes (`blob.constructor === Blob`).
- **An empty reason phrase over celld's peer protocol reads as none.** A Durable Object's response
  whose status text was set to "" reaches a caller on another node through celld's protocol with
  its status's reason phrase (`Not Found`): the protocol cannot tell an empty one from none.
  CellB's own links and workerd's cluster protocol keep it empty.
- **A workerd cluster's cache holds its values in memory on CellB's nodes.** The nodes of a
  workerd cluster share one Cache API cache, CellB's and workerd's alike, as
  `workerd serve --cluster-addr` keeps it (server/services/cache-cluster.rs,
  statewalker/cellb.dev#564), and nothing of it across a restart. workerd spools each value its
  node holds, or keeps a near copy of, to a file in `<path>/cluster-<node>/`; CellB holds it whole
  in memory until the protocol drops it, so a CellB node's share of the cache is bounded by its
  memory rather than its disk. Keep large responses out of the Cache API on such a node.
- **A CellB node's cluster cache answers its peers only.** Through the cluster port, a request to
  a node's `<script>-cache` that names no sender (`forwardedBy`) is served on workerd by the
  cache's own protocol (a Worker's Cache API subrequests: `GET`, `PUT`, `PURGE`); CellB refuses
  it. workerd's nodes always name themselves, so a cluster of the two runtimes does not see this.
- **A node of the listing that serves no cluster port holds keys nobody can reach.** A browser
  host over a workerd-format bucket without `cluster` takes a node lease like any node once it
  runs a Durable Object, so every node (workerd's too) ranks it for its share of the cache's
  keys, which then miss everywhere, and whose deletes reject (`Unable to delete cached
  response.`), as for any node of a workerd cluster that cannot be reached. Its Durable Objects
  cannot be called from the other nodes either: give every node over a shared bucket the
  cluster key.
- **A celld-format fleet's nodes keep a cache each.** `cellb serve --bucket` in celld's format
  keeps a cache per node, as a single `workerd serve` does, in its data directory when it has
  one, so a match served by another node misses, and a node with a data directory keeps its
  entries across a restart. (The threads of `startProjectShards` share the main thread's cache,
  as a multithreaded workerd's threads share its coordinator's, and a browser's shards and tabs
  one OPFS directory.)
- **A browser's shards and tabs on one LTX store do not share R2's objects.** A multithreaded
  `workerd serve` keeps one local `bucket` service for its threads, and the threads of Node's
  `startProjectShards` share the main thread's store. In a browser, each shard or tab keeps R2's
  objects in its own files (`<name>-files-<shard>/r2/`), so an object put through one shard is not
  found through another. KV's values over 64 KiB are shared there (below `services/kv/` of the LTX
  store's FilesApi).
- **A `no_bundle` project loads its modules one by one on Node only.** As `workerd serve` does,
  CellB on Node does not bundle such a project's `main`: its modules are the files of main's
  folder by wrangler's module rules (`node_modules` and dot-folders left out), each named by its
  path from that folder, with its own `import.meta`, and `import()` and `require()` find them by
  name (statewalker/cellb.dev#560; `modules-no-bundle`, `modules-no-bundle-legacy`). What still
  differs:
  - A browser bundle, a site and a `cellb build` folder still bundle `main` into one module, as
    without `no_bundle`: every module sees that module's `import.meta`, and `import()` and
    `require()` find none of the other files (both scenarios, pinned in browsers).
  - CellB compiles every module when the project loads, as workerd's original module registry
    does: a file of the folder that does not parse fails the load, where workerd's new registry
    (from 2026-11-17) compiles a module only when it is imported.
  - A module nothing has imported yet is not found by `require()`: workerd evaluates it then.
  - CellB's `/bundle` (`node:fs`) holds none of the modules, where workerd's holds the Worker's
    modules (io/worker-fs.h).
- **In Chromium, the Cache API stores a `Content-Encoding: br` body as it is.** On workerd, and
  in Node, a response put with `Content-Encoding: br` is stored compressed with Brotli and
  decompressed again when matched ([Workers](services/workers.md)). Chromium's
  `CompressionStream` and `DecompressionStream` take only gzip, deflate and deflate-raw, and CellB
  bundles no Brotli codec, so in a browser the body is stored as given, with its own
  `Content-Length` (`cache-api-brotli`, pinned). gzip is compressed as on workerd everywhere.
- **The input lock in a browser, and promises other than `Promise.withResolvers()`'s.** As
  workerd's input lock, sibling `blockConcurrencyWhile()` sections run one after another
  (statewalker/cellb.dev#346), a `setTimeout()`/`setInterval()`/`scheduler.wait()` callback set
  outside the open sections fires once they end (statewalker/cellb.dev#518), and, with
  `handle_cross_request_promise_resolution`, a `Promise.withResolvers()` promise an object made
  and another request settles (a Worker's event, another object's) settles once they end, so
  also an `async` function awaiting one (`wd-actor-cross-context-promise`,
  `do-cross-request-promises`, statewalker/cellb.dev#339). Telling where code comes from needs
  async context: Node has it; a browser has none (Chromium has no `AsyncContext`), so there
  CellB reads the `node:async_hooks` polyfill's frames (nodejs_compat) and V8's async stack
  traces instead, which mark each object's event and each stateless Worker event, and, in any
  browser, what runs synchronously inside an event's handler or a section's callback (up to its
  first `await`: a timer set there, a SQL cursor of another object refused there); code whose
  origin none of these shows runs as called. What remains:
  - `new Promise(executor)`'s own resolvers, and a `Promise` subclass's, settle at once when
    another request calls them (`do-cross-request-promises-executor`, pinned). workerd tags every
    promise with its request and queues the reactions; plain JavaScript can hold only resolvers
    it hands out, and holding these would mean replacing Worker code's `Promise`. That breaks
    its identity, which workerd-valid code relies on (`p.constructor === Promise`, also for every
    `async` function's result; `Promise.toString()` showing `[native code]`; libraries'
    `isPromise` checks and polyfill detection), so `Promise` stays the realm's;
  - on an in-browser site (`createProjectSite`), `Promise.withResolvers()` is not held either: a
    site's modules get Workers globals by name, and `Promise.withResolvers` is a member of the
    realm's `Promise`;
  - an object awaiting a promise another request made and settles (a Worker's promise kept in a
    global) continues at once; workerd follows it through the object's input lock, so there it
    waits for the open sections. An `await` calls nothing the runtime can wrap;
  - workerd settles such a promise at once and holds only its reactions; CellB holds the
    settlement. Only a reaction added inside the open section after the settlement tells them
    apart, and it waits for the section on both (a deadlock, as on workerd).
  workerd's input gate also defers outbound `fetch` completions while storage is in flight; CellB
  does not, and what celld does there is not recorded.
- **Some celld examples are not run.** These are `python` (Pyodide Python Workers, which CellB refuses:
  see below), `wasm` (it needs the Rust toolchain to build), and `container` and `sandbox` (they
  need Docker or Podman; `packages/containers` runs a WASIX version of the container example
  through `ctx.container` instead: [Containers](services/containers.md); `@cloudflare/sandbox`
  needs its Docker image). As celld ships them,
  `pi` and `opencode` need a model on the network. `examples/agents` runs both against a fake
  OpenAI-compatible model, adapted to take their model from an endpoint in their vars.
- **The LTX store's room check is a hint.** Before a compaction it compares the cell's size with
  `navigator.storage.estimate()`, which overstates the room in a Playwright (off-the-record)
  context, where OPFS lives in memory with its own limit. A write past the limit still fails
  cleanly (`storage quota exceeded writing …`), with nothing left half-written.
- **The LTX log of fleet buckets keeps each cell's pages in memory.** `ltxLog`
  (`src/bucket/ltx-log.ts`, behind `celldBucket` and `filesApiLtxLog`) holds the pages it last
  wrote per cell; `bucket: { ltx }` reads a cell page by page instead.
- **On Node 22, TEXT is read only up to its first NUL.** SQLite stores a string such as
  `"a\u0000b"` whole (`hex(x)` is `610062`), and in a browser, on Node 24, and on workerd,
  `sql.exec` reads it back whole. Node 22's `node:sqlite` returns the text cut at the NUL (`"a"`),
  and its API has no way to read the rest. This includes Durable Object KV keys (`kv.list()`
  returns them cut). On Node 22, keep NULs out of TEXT, or store such values as BLOBs
  ([cellb.dev#280](https://github.com/statewalker/cellb.dev/issues/280); `test/p83-text-with-nul.test.ts` pins both).
- **The workspace runs CellB from its TypeScript sources**, while the published package runs from
  `dist/` (`publishConfig.exports`). `scripts/pack-check.mjs` checks the built package in CI, so a
  change that only breaks the build shows up there and not in the workspace's tests.

## In workerd's storage format

What differs from workerd when objects are kept in its format and nodes of both runtimes share a
cluster (behaviour where CellB follows celld, values of cross-runtime stub calls, the `ltx`
browser storage) is in [Storage formats](workerd-format.md#what-differs-from-workerd).

## Out of scope, on purpose

- **Limits per object** (CPU time, memory, storage size).
- **Opaque-origin iframes for untrusted code.** A loaded Worker is isolated from the project's realm,
  not from the origin.
- **Capacity hand-off (`/peer/handoff`), and celld's node bundles.** A CellB node never accepts
  cells it was not asked for. It leads, follows and recovers sessions of celld's log tier, but does
  not write node bundles (they are optional in celld's protocol) and does not read them: a dead
  celld leader whose session left bundles is recovered by a celld node, so in a fleet whose celld
  nodes are all gone, such a session waits for a celld node to start. Browser nodes neither lead
  nor follow (they have no peer server): their writes are acknowledged by the bucket.
- **KV and queue data in a celld fleet bucket.** celld is deprecated, and CellB targets full
  compatibility with workerd: KV and Queues run `workerd serve`'s own services in both storage
  formats, so a namespace or a queue does not move between celld and CellB through a bucket. KV and
  queue data an older CellB kept in celld's layout moves into workerd's services once
  ([KV](services/kv.md), [Queues](services/queues.md)).
- **A browser node on a celld fleet bucket holds celld's readiness.** It has no peer server, so its
  node record reports memory pressure (celld must not place cells on a node it cannot reach), and
  celld's first-readiness gate keeps a celld node that starts meanwhile unready.
- **Python Workers.** workerd runs them (experimental) only from config.capnp, behind the
  `python_workers` flag and its Pyodide bundle; `workerd serve` with a wrangler config refuses a
  `.py` main. CellB has no Pyodide: it refuses a `.py` main with a message that says so (P94;
  the flag alone on a JavaScript Worker changes nothing), and runs Python in a container class instead
  ([Containers](services/containers.md)). Tracked in [cellb.dev#400](https://github.com/statewalker/cellb.dev/issues/400).
- **Telemetry is partial.** Invocations, `fetch` subrequests, Durable Object calls and `console.*`
  are exported as workerd exports them ([telemetry.md](telemetry.md), P93). Not yet: storage and
  binding spans ([cellb.dev#397](https://github.com/statewalker/cellb.dev/issues/397)), a trace continued on another node ([cellb.dev#398](https://github.com/statewalker/cellb.dev/issues/398)), hibernatable WebSocket events,
  dynamic Worker consoles, `cpu_time_ms` and any export from a browser ([cellb.dev#399](https://github.com/statewalker/cellb.dev/issues/399)).
  A request answered with a WebSocket lasts as long as its session and ends `exception` or
  `responseStreamDisconnected` as workerd's does, but for a hibernatable WebSocket, or one that
  came from another realm or node (a loaded Worker's isolate, an object on another node): that
  request ends when it answers, with `ok`.
