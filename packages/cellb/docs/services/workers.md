# Workers

A Worker is a project's `main` module. Its `fetch` handler answers the requests the runtime instance
receives. CellB loads a project from its wrangler configuration (`wrangler.jsonc` plus its `main`)
without changes. In Node, `loadNodeProject` bundles `main` with esbuild, as `celld deploy` does; in
a browser, `browserProjectRuntime` runs it in a worker. A project with `assets` and no `main` is a
static site ([Static assets](static-assets.md)).

```jsonc
{ "name": "hello", "main": "index.js", "compatibility_date": "2026-01-01" }
```

```js
export default {
  async fetch(request, env) {
    return new Response("Hello from cells! url=" + request.url, {
      status: 200,
    });
  },
};
```

This is celld's `hello` example ([conformance/celld-examples/hello](../../conformance/celld-examples/hello/index.js)),
copied unchanged. The conformance suite runs it on CellB in Node and in Chromium and compares the
answers with `workerd serve`'s recording ([Conformance](../conformance.md)).

## A Worker gets the answers workerd serve gives

- An uncaught error produces workerd serve's `500` with no `content-type` and the body
  `Internal Server Error` (as does a request to a Worker that exports no `fetch()`), and
  `Uncaught <stack>` on stderr (celld answers JSON,
  `Worker failed: rejected: <name>: <message>`). A handler that returns something other than a
  `Response` fails with workerd's `TypeError: Incorrect type for Promise: the Promise did not
  resolve to 'Response'.`
- `cellb serve` writes its answers on the wire as workerd serve's HTTP server does
  ([cellb.dev#535](https://github.com/statewalker/cellb.dev/issues/535),
  [#536](https://github.com/statewalker/cellb.dev/issues/536)). A body of known length (bytes,
  text, a Blob, a FormData, a `FixedLengthStream`'s, a `fetch()` answer received with a
  `Content-Length`, an R2 object's `body`, a KV value's `get(key, "stream")`) goes with
  `Content-Length`, any other chunked (close-delimited to an HTTP/1.0 client); a `204` or `304` gets no length and a `205` `Content-Length: 0`; a HEAD answer
  announces its body's length unless it is 0, or keeps the Worker's own `Content-Length`. The
  Worker's `Connection`, `Keep-Alive`, `TE`, `Trailer`, `Upgrade`, `Content-Length` and
  `Transfer-Encoding` are not sent, nor a `Date` the Worker did not set. A client that asked to
  close gets `Connection: close` last and the connection ends after the answer; one that
  half-closes after its request still gets the whole answer. An exception (or `Response.error()`)
  is a bare `500 Internal Server Error` with `Connection: close` first; a body that fails drops the
  connection (before the head if it failed first); a body whose client goes away is cancelled.
  A body whose Response says `Content-Encoding: gzip` (exactly) or `br` goes compressed, chunked,
  unless the Response was made with `encodeBody: "manual"`, which sends it as it is (workerd's
  `getContentEncoding`; [#544](https://github.com/statewalker/cellb.dev/issues/544)). A Fetcher's
  answer made so on the far side (a Worker Loader's code's too, from its isolate, and a Response
  such code returns from an RPC method), which the Worker returns unread, goes with its bytes as
  they came and their `Content-Length`, as workerd's pump passes them through
  ([#574](https://github.com/statewalker/cellb.dev/issues/574)).
  A Worker's 101 goes out with its headers, its `Sec-WebSocket-Protocol` (the subprotocol it
  chose, or none) among them, where CellB used to pick the first the client offered.
  A WebSocket upgrade the Worker answers with anything but its 101 gets that answer as any other,
  on a connection that goes on serving; any other upgrade (`Upgrade: h2c`) is a plain request,
  with the client's `Upgrade` and `Connection`
  ([#546](https://github.com/statewalker/cellb.dev/issues/546)). A node's `close()` drains as
  workerd serve does on SIGTERM: no new connection, the idle ones closed, the requests in flight
  answered with `Connection: close`, an answer already streaming finished, each connection ended
  after its answer, an open WebSocket kept until it closes, all within `drainMs` (5 s)
  ([#545](https://github.com/statewalker/cellb.dev/issues/545)).
- An inbound request has `request.cf` set to `{ clientIp }`, the connecting peer's socket address
  as workerd serve spells it, port included (`127.0.0.1:52144`, `[::1]:52144`); `X-Forwarded-For`
  and `CF-Connecting-IP` change nothing (celld: `{}`). `cellb serve` gives it; a server of your
  own that hands Node requests to a runtime gives it with `withClientAddress(request,
  { address, port, family })` from `req.socket`'s `remoteAddress`, `remotePort` and
  `remoteFamily`. A request handed to the runtime without one, and every request in a browser,
  where no peer address is known, gets the local host's `127.0.0.1:0`.
- A promise the Worker leaves rejected stays the Worker's problem. On Node, where the Worker shares
  the host's process, CellB passes it to `onUnhandledRejection` (which by default prints one line on
  stderr) instead of the process's `unhandledRejection` listeners. The Worker's global
  `addEventListener("unhandledrejection")` and `addEventListener("rejectionhandled")` see them
  first, as in workerd, in Node and in browsers.
- An exception thrown by an event listener is the Worker's too, as workerd deals with it under
  `spec_compliant_dispatch_exceptions` (on from compatibility date 2026-09-15): it is reported
  as an `error` ErrorEvent at the Worker's global (`message` `Uncaught Error: …`, not
  cancelable), then as one `Uncaught` line on stderr, and the other listeners still run. Before
  that date, or with `no_spec_compliant_dispatch_exceptions`, the first one ends the dispatch
  and propagates out of `dispatchEvent()` or `controller.abort()`. This holds for `EventTarget`,
  `AbortController` and `AbortSignal` (a Request's `signal` too), `MessageChannel` ports,
  WebSockets and the global scope's `addEventListener`, in Node and in browsers; on Node such an
  exception used to end the host process. `reportError(e)` reports as workerd's does, and a
  listener returning `true` cancels the event. The `dispatch-exceptions` and
  `dispatch-exceptions-early` projects check both sides against `workerd serve`.
- An event target's `on<type>` property is a handler, as workerd's: `target.onfoo = fn` (any
  `EventTarget`, the global's `globalThis.onfoo`) runs when `foo` is dispatched there, read
  before the listeners run, called after the capturing ones and before the others with the
  global as `this`; a WebSocket's, an AbortSignal's and a MessagePort's standard attributes keep
  their place among the listeners. The `dispatch-handlers` project checks it against
  `workerd serve` ([Gaps](../gaps.md): a browser's own global attributes, Node's order of
  capturing listeners).
- A listener that returns a value (an `async` one returns a promise) gets workerd's warning, once
  per event target: `An event handler returned a promise that will be ignored…`. As workerd says
  it to its inspector alone, CellB says it to Node's: a DevTools attached to `node --inspect`
  shows it, and nothing is printed ([Gaps](../gaps.md)).
- `new Response("text")` carries `text/plain;charset=UTF-8`, because the Fetch standard adds it.
  celld sends no `Content-Type`.
- The Cache API (`caches.default`, `caches.open(name)`) keeps what `put()` stores, as
  `workerd serve` keeps it ([cellb.dev#534](https://github.com/statewalker/cellb.dev/issues/534)):
  workerd's `caches` (api/cache.c++) over a port of the cache service `workerd serve` gives a
  `wrangler.jsonc` (`CacheDirectory`, server/services/cache.rs; `src/bindings/cache-directory.ts`).
  Entries are files of the project's data directory, as workerd serve keeps them (`<data>/cache`,
  [workerd's format](../workerd-format.md); a celld-format directory's `files/cache`), so they
  outlive a restart and either runtime reads the other's; without a data directory they are kept
  in memory, and in a browser in OPFS (`cache/` of its `filesDir`). Named caches are separate,
  `open("")` is the default one, and a name of 1024 UTF-8 bytes or more is refused (`Cache name
  is too long.`). The threads of `startProjectShards` share one cache, the main thread's (in
  `files`' `cache/`, else `<data>/cache/`, else memory), which answers every thread over a port,
  as a multithreaded workerd keeps its cache services on its coordinator thread; the caches the
  threads of CellB 0.30 kept (`<data>/s<i>/files/cache/`) move into it when the project starts.
  So do a browser's shards and tabs (`startProjectShards`, `joinProjectShards`): one cache in the
  OPFS directory `<name>-cache`, which each runtime uses under the entries' Web Locks (shared to
  match one, exclusive to put or delete it), a match reading its head and body from one version
  of the entry's file, so a put replacing an entry waits until a body being read is read, as
  workerd's open file keeps reading a record renamed over; the entries a shard kept before
  (`<name>-files-<shard>/cache/`) move in when it starts. The nodes of a workerd cluster
  (`cellb serve --bucket` in workerd's format, a browser host given `cluster`, and workerd's own
  nodes) share one cache, as workerd's `<script>-cache` in a cluster: each key is held by the
  node rendezvous hashing ranks first among the live nodes, which the others ask over the
  cluster port and whose answers they keep for a lease (1 s by default), so a match served by
  any node finds what any other stored, and a put or delete is acknowledged once no node can
  still serve the old value. A node serves its keys 25 s after it joined (the keys it would
  hold miss meanwhile) and stops as it leaves; nothing is kept across a restart, and a delete
  whose holder cannot be reached rejects (`Unable to delete cached response.`). The cache's
  times follow the node's lease (`leaseTtlMs`, workerd's 20 s by default), as workerd's
  `unsafeTimeDivisor` divides both: give every node of a cluster the same lease, or their times
  disagree and a node may serve a near copy of a value a write replaced. A celld-format fleet's
  nodes keep a cache each ([Gaps](../gaps.md)).
  - `put()` rejects, with workerd's TypeErrors, a request that is not a `GET`, a `206`, a
    `Vary: *`, an error response, one with a WebSocket, and a body that was used or is locked; a
    `304` stores nothing. It reads the body at once (`bodyUsed` is true right after the call),
    and sends it with its `Content-Length` where workerd knows its length (as `cellb serve` does,
    above), which the stored entry keeps.
    What is stored, and for how long, follows that service (http-cache-semantics as a shared
    cache): nothing with `no-store`, `private`, `Set-Cookie` (`private=set-cookie` drops the
    header instead), a request `Authorization` without `public`, `s-maxage` or
    `must-revalidate`, a status it does not know, or a status it does not store by default
    without freshness information; a lifetime of `s-maxage`, else `max-age`, else `Expires` less
    `Date`, else a tenth of the time since `Last-Modified`, less `Age` (`immutable`: at least a
    day; `no-cache` and `proxy-revalidate`: none, which deletes the entry). Bodies of more than
    512 MiB and heads of more than 1 MiB are not stored. A body put with `Content-Encoding: gzip`
    or `br` is stored compressed and decompressed again when matched (`encodeBody: "manual"`:
    stored as given; Chromium has no Brotli, so there a `br` body is stored as given:
    [Gaps](../gaps.md)).
  - `match()` gives a fresh entry, else `undefined`; a request that is not a `GET` misses unless
    `ignoreMethod`. The key is the request's URL as the URL standard writes it, fragment and query
    included, or its `cf.cacheKey` when that is a non-empty string; a key that is no
    `scheme://host` URL without user info is refused (`Invalid URL. Cache API keys must be
    fully-qualified, valid URLs.`). The answer carries `cf-cache-status: HIT` and the body's
    `Content-Length`, a `Range` gives a `206` (several ranges as `multipart/byteranges`, an
    unsatisfiable one a `416`), `If-None-Match` or `If-Modified-Since` a `304`, and its headers
    and its `clone()`'s are immutable. `delete()` is true when it removed a fresh entry.
  - At global scope `put()` throws, and `match()` and `delete()` reject, with workerd's
    `Disallowed operation called within global scope.`; Workers a Worker Loader loads have no
    cache (`No Cache was configured`), as on workerd serve. `keys()`, `matchAll()`, `add()`,
    `addAll()`, `caches.has()`/`delete()`/`keys()`/`match()` throw `the method is not
    implemented.`
- `HTMLRewriter` is lol-html compiled to WASM (Miniflare's `html-rewriter-wasm`), loaded on first use.
- The constructors of `WorkerEntrypoint`, `DurableObject` and `WorkflowEntrypoint` check as
  workerd's: called without `new` they throw JSG's TypeError (`Failed to construct
  'DurableObjectBase': Please use the 'new' operator, …`, naming `DurableObject` by its C++ name);
  `ctx` must be an object for `WorkerEntrypoint`, a DurableObjectState for `DurableObject` and an
  ExecutionContext for `WorkflowEntrypoint` (an object inheriting from one passes, a spread copy
  does not), and `env` an object or a function (`constructor parameter 2 is not of type
  'Object'.`). The `entrypoint-construct` project checks them against `workerd serve`.
- A `fetch()` through a Fetcher (`ctx.exports.X.fetch()`, a service binding, a Durable Object's
  or a facet's stub, `env.ASSETS.fetch()`, a loaded Worker's entrypoint, a container port's
  `getTcpPort(port).fetch()`) follows the redirects the other side answers, as workerd's does
  ([cellb.dev#532](https://github.com/statewalker/cellb.dev/issues/532)). A `301`, `302`, `303`,
  `307` or `308` with a `Location` is followed through the same Fetcher, to another origin or
  scheme too (it never leaves for the network), at most 20 times (`TypeError: Too many
  redirects.` with the URLs). A `303`, or a `301` or `302` after a `POST`, becomes a `GET`
  without a body; another redirect sends the body again, which a stream cannot be (workerd's
  one-time-use body error). The `Location` is resolved against the last URL as the URL standard
  does and must name an authority (`Invalid Location header; unable to follow redirect.`).
  `Authorization` goes on a redirect to another origin, from compatibility date 2025-09-01
  (`retain_authorization_on_cross_origin_redirect` keeps it). The answer's `url` is the last URL
  and `redirected` is true. `redirect: "manual"` hands a redirect back; `redirect: "error"` is
  refused as workerd refuses it, unless the project sets `fetch_redirect_error`, under which a
  redirect status rejects the fetch. The other side reads every request as an incoming one
  (`redirect: "manual"`), so a request it passes on is followed once, by the first caller, and on
  Node a request it passes to the global `fetch()` gets the origin's redirect back (in a browser
  the host follows it, [Gaps](../gaps.md)). The conformance projects `fetcher-redirects`,
  `fetcher-redirects-services` and `fetcher-redirect-flags` check this against workerd.
- What else crosses a Fetcher is workerd's too, as the `fetcher-crossing` project checks against
  `workerd serve`. The request's `signal`: aborted before the call, the fetch rejects with its very
  reason; aborted while it waits, while a redirect's body drains, between two hops or while the
  answer's body is read, it rejects with workerd's copy of the reason (an Error made from it as jsg
  makes one, `retryable` when the signal aborted without a reason or timed out) and follows no
  further. In a browser too: Worker code's `text()`, `json()`, `arrayBuffer()`, `bytes()`,
  `blob()` and `formData()` reject with the error of a body stream that fails, as workerd's do,
  where Chromium's give `TypeError: Failed to fetch`. A header whose value is empty is dropped,
  both ways, where kj drops it (the names
  workerd indexes: `content-type`, `authorization`, `accept`…). A body goes with `content-length`
  when its length is known (bytes, text, a Blob, a Response's body made from them) and with
  `transfer-encoding: chunked` otherwise, unless it gives either (in a browser too, whose
  `new Request()` drops both names: the `Request` global carries them). A URL's credentials
  (`http://user:pass@host/`) stay in the request's `url` and the answer's, and are not sent; the
  global `fetch()` does not send them either. `AbortController` and `AbortSignal` give workerd's
  reasons: `AbortError: The operation was aborted` when none is given, `TimeoutError: The
  operation was aborted due to timeout` for `AbortSignal.timeout()`. An answer the far side made
  with `encodeBody: "manual"` and a `Content-Encoding` of `gzip` or `br` is read decoded, as
  workerd's caller reads it, and sent on as it came (above; the `fetcher-encoded` project,
  [#574](https://github.com/statewalker/cellb.dev/issues/574)).
- A `Request` reads its method and `cache` as workerd's, by the project's compatibility date and
  flags ([cellb.dev#274](https://github.com/statewalker/cellb.dev/issues/274)). A method kj does
  not know is refused, `CONNECT` in any case (`TypeError: Invalid HTTP method string: <method>`);
  from 2024-10-14 (`upper_case_all_http_methods`) every method it knows is upper-cased (`patch`
  is `PATCH`), before only the Fetch standard's six. `cache` is refused before 2024-11-11
  (`cache_option_enabled`); after, it takes `no-store`, `no-cache` (from 2025-08-07,
  `cache_no_cache_enabled`) and `reload` (`cache_reload_enabled`), and refuses any other
  (`TypeError: Unsupported cache mode: <mode>`). A request with a mode goes with `Cache-Control`
  and `Pragma` `no-cache`, each unless it has its own (to the internet as the host's `no-store`,
  which adds them, a browser without a CORS preflight), and through a Fetcher with the `cf`
  workerd makes of it (`cacheTtl`, `cacheLevel`, `cacheForceRevalidate`; `cacheControl` too before
  2026-11-17, `cache_option_preserves_cache_control`). The global `fetch()` refuses a redirect
  under `redirect: "error"` with workerd's error; a `Request` takes `redirect: "error"` from
  2026-12-22 (`fetch_redirect_error`), a date after workerd's release that `workerd serve` takes
  once it is not in the future (the `request-flags-dated` project). From 2026-02-19 (`fetch_iterable_type_support`)
  a body that is an iterable or an async iterable (an Array, a Set, a generator), not a string, a
  buffer, a stream, a Blob, FormData or URLSearchParams, is a stream of its values, read one
  `next()` at a time, with no `Content-Type`; from 2026-01-15 with it
  (`fetch_iterable_type_support_override_adjustment`) a sync iterable that is not an Array and has
  a `toString` or `Symbol.toPrimitive` of its own is its text. Before, any such object is its
  text (`[object AsyncGenerator]`, `a,b`). A stream body needs no `duplex`. The `request-flags`
  and `request-bodies` projects check this against workerd.

## The compatibility date and flags

CellB compiles a project's `compatibility_date` and `compatibility_flags` as workerd does (each
flag on by its date unless its disable name is given, or by its name, plus the flags others imply
from a date), and gives these flags both ways:

- `nodejs_compat` (on from 2026-08-04, or `nodejs_compat_v2`): `node:*` modules, their bare names
  and `process.env`; `nodejs_als` alone: `node:async_hooks`.
- `global_navigator` (from 2022-03-21): workerd's `navigator` (`userAgent` `Cloudflare-Workers`,
  `hardwareConcurrency` 1, `sendBeacon()` through the Worker's `fetch`) and `Navigator`, or
  neither; `enable_navigator_language` (from 2025-05-19): its `language` and `languages`.
- `websocket_standard_binary_type` (from 2026-03-17): a WebSocketPair's ends and `new
  WebSocket()` clients start with `binaryType` `blob`, else `arraybuffer`.
- `delete_all_deletes_alarm` (from 2026-02-24): `storage.deleteAll()` also deletes the alarm.
- `spec_compliant_dispatch_exceptions` (from 2026-09-15): a listener's exception is reported and
  the other listeners run, else it ends the dispatch and propagates (above).
- `bind_asynclocalstorage_snapshot_to_request` (from 2025-06-16): a function
  `AsyncLocalStorage.snapshot()` or `AsyncLocalStorage.bind()` returns in a request runs in that
  request alone, and in another one throws `Error: Cannot call this AsyncLocalStorage bound
  function outside of the request in which it was created.`; so does an `AsyncResource` made in a
  request inside an `AsyncLocalStorage` run (of any store, `undefined` too), or in a Durable
  Object's event. A stateless event is a request of its own, and so is each call into a Worker's
  entrypoints (`ctx.exports`, a service binding), which binds by the callee's flag; all the
  events of one Durable Object instance (its constructor's too) share one, as a workerd actor's.
  What a module's top level binds runs anywhere, as everything does without the flag. The
  `als-snapshot` projects check this against workerd.
- `enable_request_signal` (from 2026-11-17): an incoming request's `signal` aborts with
  `AbortError: The client has disconnected` when its client goes away before the handler is done
  (on `cellb serve`, a reset connection; in a browser, a page that gives up on an answer its
  Worker streams, but not on one that has not started: [Gaps](../gaps.md#other-gaps)). The
  handler is done once it threw or answered with no body, bytes or another server's body; a body
  it streams itself keeps it running. `request_signal_passthrough`: a subrequest made with
  the request (`fetch(new Request(url, request))`, `{ signal: request.signal }`) takes the signal.
  Either way the signal also aborts when the runtime closes. A Durable Object's request `signal`
  follows its caller's by the object's Worker's flag.
- A request whose client goes away before its answer is complete is not waited for any more,
  whatever `enable_request_signal` says: what its handler returns or throws then goes nowhere and
  is not logged. Once the `waitUntil()` work of its event is done (what the signal's listeners
  add included), its pending subrequests are cancelled, the far side seeing its client go away (a
  Durable Object's or a service's `request.signal` aborts, by its own flag), and its timers are
  cleared; a subrequest or a timer it starts after that never runs, and a promise waiting for one
  never settles, as workerd tears the request's IoContext down
  ([#547](https://github.com/statewalker/cellb.dev/issues/547); what it does not do yet:
  [gaps](../gaps.md)).
- `enhanced_error_serialization` (from 2026-04-21, `legacy_error_serialization` turns it off):
  errors cross `structuredClone()`, storage, queues, attachments and RPC in workerd's own encoding
  (custom names and own properties kept), else V8's
  ([Conformance](../conformance.md#errors-as-workerd-serializes-them)).
- `cache_option_enabled` (from 2024-11-11): a `RequestInit` may give `cache`; without it
  `new Request()`, the global `fetch()` and a Fetcher's `fetch(url, init)` (a binding, a stub,
  `ctx.exports`) refuse the field (`The 'cache' field on 'RequestInitializerDict' is not
  implemented.`), as the `cache-option` and `request-flags-early` projects check against workerd.
  It and the other flags of a `Request` (above) are read from one policy
  (`requestPolicyOf`): the project's, or a Worker Loader's code's own.

`createProjectRuntime(...).unsupported` reports a flag named both ways (workerd refuses to start)
and a named flag CellB does not act on (`KNOWN_COMPATIBILITY_FLAGS` lists those it does). The
[compatibility matrix](../workerd-matrix.md#compatibility-flags) lists every flag of
the pinned workerd with what CellB does with it.

## Worker code reaches public addresses only

As on `workerd serve` with a wrangler configuration, the Worker's global `fetch()`,
`cloudflare:sockets`' `connect()` and `new WebSocket(url)` reach public addresses only, with
workerd's errors for the others: `Network connection failed: connecting to 127.0.0.1:8080 is not
allowed` from `fetch()`, `internal error; reference = …` for a WebSocket upgrade, and a socket whose
`opened` rejects with `proxy request failed, cannot connect to the specified address`. Loaded code
(Worker Loader) without a `globalOutbound` of its own reaches what the project does. Bindings
(service bindings, Durable Object stubs, the `ai` and `browser` endpoints) are not filtered. The
host opens private and loopback addresses, as workerd's `network = (allow = ["public",
"private"])`:

```ts
import { loadProject, PRIVATE_NETWORK } from "@statewalker/cellb/node";
const project = await loadProject("./app", { network: PRIVATE_NETWORK });
```

`network` takes workerd's rules (`allow`, `deny`: `public`, `private`, `local`, `network` and
CIDRs such as `10.1.0.0/16`); `cellb serve --allow-private-network` sets
`PRIVATE_NETWORK`. On Node a name is checked after DNS; in a tab, only IP literals and `localhost`
([Gaps](../gaps.md#other-gaps)).

## Cloudflare Access: who the visitor is

On Cloudflare, [Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
signs visitors in before the Worker runs, and the Worker reads who they are from `ctx.access`:

```js
export default {
  async fetch(request, env, ctx) {
    const visitor = await ctx.access?.getIdentity(); // { email, name, groups, … }
    return new Response(`Hello, ${visitor?.email ?? "whoever you are"}`);
  },
};
```

`ctx.access` is undefined unless the host says what fills it. As with `network`, that is the host's
option and never the project's configuration. There are two:

```ts
// Real Access stands in front of this host (a Cloudflare Tunnel, or a proxied DNS record).
await loadProject("./app", { access: { team: "acme", aud: "<the application's AUD tag>" } });
// Local development: every visitor is the one `access.dev` in wrangler.json invents.
await loadProject("./app", { access: "dev" });
```

- **With a team**, every request needs the JWT Access adds to it (`Cf-Access-Jwt-Assertion`), static
  assets and WebSocket upgrades included. CellB checks its signature against the team's keys
  (`https://acme.cloudflareaccess.com/cdn-cgi/access/certs`), its team, its application and its dates,
  and answers `403` to any other request: somebody who finds the host's own address cannot go around
  Access. `getIdentity()` asks Access (`/cdn-cgi/access/get-identity`) at each call, and gives
  `undefined` when Access does not answer with an identity (a service token may have none).
  `aud` may be a list, for several applications in front of one host. `required: false` lets
  requests without a JWT in, with no `ctx.access`, for hosts whose Access application has a Bypass
  policy on some paths; a JWT that does not hold is refused all the same. When the team's keys cannot
  be read, the answer is `503`; a key read before goes on being used. On the command line:
  `cellb serve --access-team acme --access-aud <AUD>` (`CELLB_ACCESS_TEAM`, `CELLB_ACCESS_AUD`).
- **With `"dev"`**, `ctx.access` is what `wrangler dev` makes of `access.dev` (`aud`, `identity`).
  Without this option the block does nothing but give a warning, so a configuration written for
  development never signs anybody in on a server.
- As on Cloudflare, only the Worker the visitor's request reaches has it: Durable Objects, service
  bindings, `ctx.exports` and loaded Workers do not. Pass them what they need.
- Unlike on Cloudflare, a Worker with static assets has it too. There, the assets' router does not
  pass it on, and a Worker checks the header itself.

`workerd serve` has no setting for Access (its `wrangler.json` refuses `access`), so there is no
recording of it to compare with: CellB follows Cloudflare's documentation and what `wrangler dev` gives.
It has not been run behind a real Access account.

## Node and browsers give a Worker different globals

- **In Node the project's Worker shares the host's realm and process.** `process.env` is the
  host's, and code that writes to `globalThis` affects the whole runtime instance
  ([Security & isolation](../security.md)). Under `nodejs_compat`, the project's text `vars` are
  added to `process.env` wherever the host has not already set them.
- **In a browser, `process.env` holds the project's text `vars`** under `nodejs_compat` (named,
  or on by date from 2026-08-04) from compatibility date 2025-04-01, as on workerd.
  `nodejs_compat_populate_process_env` and `nodejs_compat_do_not_populate_process_env` override
  the date on both hosts, and do nothing without `nodejs_compat` or `nodejs_compat_v2`;
  `nodejs_compat_v2` alone does not fill it. `node:fs` and `node:os` load with no host
  behind them (`existsSync` is false, `os.cpus()` is empty), except workerd's read-only `/bundle`
  of the bundle's non-JS modules, which `node:fs` also reads on Node ([Gaps](../gaps.md)). Other Node.js modules without a browser
  polyfill load as stubs that throw when called.
- **Firefox has no streaming request body.** CellB gives Worker code a `request.body` that reads the
  whole body first. If the Worker forwards it as the body of another request, Firefox sends the text
  `[object ReadableStream]` ([Gaps](../gaps.md#firefox-and-webkit)).

## How it is checked

celld's `hello`, `webapi`, `router` and `body` examples, and CellB's `worker-details`,
`runtime-api` and `node-compat` projects, on Node and in Chromium. `ctx.access` is checked on Node
against a stand-in for an Access team (`test/p102-cloudflare-access.test.ts`).

## What breaks

- **Configuration CellB does not support is reported in `createProjectRuntime(...).unsupported`**
  instead of being silently ignored. [Gaps](../gaps.md#other-gaps) has the full list, from
  service bindings to other scripts to compatibility flags CellB does not know. Browser tabs log it as
  `cellb: project … shard …: unsupported: …`.
- **Python Workers do not run**, because CellB does not include Pyodide.
