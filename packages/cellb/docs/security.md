# Security and isolation

CellB is a library, and the embedder decides what code it runs and where. This page says what
CellB isolates, what it leaves shared, and what each setting exposes, so that you can choose the
boundary instead of assuming one. Terms are those of the [Glossary](../../../GLOSSARY.md).

## The project's own Worker is trusted code

The project's Worker and its Durable Objects run in the host's realm, not in an isolate:

- **In Node** they share the host's process: `process`, `process.env`, the module cache, and every
  global. Code that writes to `globalThis` affects the whole runtime instance.
- **In a browser** they share the worker that hosts the project, and so the origin: its OPFS,
  IndexedDB, cookies through the router, and the network.

Run as a project only code you would run in the host itself.

## A loaded Worker is isolated from the project, not from the host

Code handed over at run time through a Worker Loader binding ([Dynamic Workers](services/dynamic-workers.md))
runs in a realm of its own:

| Host | Realm of a loaded Worker |
|---|---|
| Node (`loadProject`, `loadNodeProject`) | a worker thread, always |
| Browser, with `isolateScript` | a Dedicated Worker of its own |
| Browser, without `isolateScript` | **none: the project's realm** |

In its own realm a loaded Worker does not see the project's globals or `env`. Its `env` holds what
its `WorkerCode` declares: plain values are copied, and bindings become stubs whose every call goes
back to the parent runtime instance. A loaded Worker therefore reaches the project's storage, other objects
and services only through what it was given.

What that realm does **not** take away:

- **The host's own APIs.** A Dedicated Worker runs on the page's origin, with the origin's
  storage APIs and network; a worker thread runs in the host's Node process.
- **The network, beyond `fetch`.** `globalOutbound: null` replaces the global `fetch()` with one that
  throws; a Fetcher as `globalOutbound` receives its fetches. Neither removes the host's other
  network APIs, such as the `WebSocket` global.
- **Private addresses, by name, in a tab.** Worker code's `fetch()`, `connect()` and
  `new WebSocket(url)` reach public addresses only, as on `workerd serve` with a wrangler
  configuration: loopback (127.0.0.0/8, ::1), private (10/8, 172.16/12, 192.168/16, fc00::/7),
  link-local (169.254/16, fe80::/10), CGNAT (100.64/10) and reserved ranges are refused, workerd's
  `PeerFilter` rules. On Node the address is checked after DNS and the connection dials the
  address checked, redirects included. A tab cannot resolve names: it refuses IP literals and
  `localhost`, and a name resolving to a LAN address goes through (the browser's own
  Private Network Access rules still apply). Only the host opens private addresses
  (`network: { allow: ["public", "private"] }`, `cellb serve --allow-private-network`), never a
  project's wrangler configuration. Bindings, peers, the bucket and the endpoints the host names
  (`ai`, `browser`) are not filtered.
- **CPU, memory and storage.** CellB enforces no limits per Worker or per object. Calls into a loaded
  Worker have no timeout, and one that never returns holds its caller.

Running untrusted code needs more than CellB gives: an opaque-origin iframe or a separate origin in
a browser (out of CellB's scope, [Gaps](gaps.md#out-of-scope-on-purpose)), a separate process
or container on a server. Code that is not JavaScript (Python, PHP, shell) can run in a
[container](services/containers.md): a WASIX sandbox with no network out and only the files its
mounts' FilesApi allows.

### Which entry points isolate loaded Workers

In a browser, a loaded Worker gets a realm of its own only when the runtime instance has an `isolateScript`.
Some loaders set one for you:

| Entry point | Loaded Workers isolated by default? |
|---|---|
| `loadProject` from `@statewalker/cellb/node` | yes, a worker thread each |
| `loadNodeProject` | yes, a worker thread each |
| `loadProject` from `@statewalker/cellb/browser` | yes, a Dedicated Worker each (the package's isolate worker); `isolateScript: false` turns it off |
| `browserProjectRuntime` (also with `site`) | no: only with `isolateScript`, and then all but those its `isolates(id)` leaves in the project's realm |
| `startProjectShards`, `joinProjectShards` | no: only when the shard worker calls `serveProjectShard({ isolateScript })` |
| `createProjectRuntime` | no: only when the host adapter passes `isolatedModules` (the loaders above do) |

## What an origin's pages share

- **Cookies passed through `installProjectRouter` are readable by the page and are all `Path=/`.**
  Browsers drop `Cookie` and `Set-Cookie` from the requests and responses that script builds, so the
  router stores the Worker's cookies with the Cookie Store API; cookies written by script cannot be
  `HttpOnly` ([Running in a browser](browser-host.md#what-breaks)).
- **Cells in OPFS belong to the origin.** Any page or worker of the origin can open the same storage.

## What a fleet bucket's credentials grant

- **A page's S3 credentials are visible to its user.** A browser node signs each request itself, so
  its key is in the page, with a same-origin proxy too. Give it a key limited to the bucket and
  prefix ([Running in a browser](browser-host.md)).
- **Bucket access is fleet access.** The fleet's peer secret is an object in the bucket
  (`fleet/peer-auth.json`); CellB reads it from there to authenticate celld's peer requests. A key
  that can read the fleet's prefix can read that secret.
- **Peer requests are authenticated** (Node). `startCelldPeerServer` accepts a request only if it
  is signed with the fleet's HMAC-SHA-256 secret, carries a timestamp within ±30 s and a nonce not
  seen before, and is addressed to this node
  ([celld compatibility](celld-compatibility.md#a-mixed-fleet-cellb-as-a-celld-peer-node)).

## Cloudflare Access in front of a host

With `access: { team, aud }` ([Workers](services/workers.md#cloudflare-access-who-the-visitor-is)) a
host answers only requests that Access let through: it checks the JWT Access adds to each of them. The
`Cf-Access-Jwt-Assertion` header proves nothing by itself: without the option CellB passes it to the
Worker unchecked, as anybody may have sent it. The check covers the public ingress (`runtime.fetch`), not
the links between a cluster's nodes, which have keys of their own. A JWT holds until it expires:
somebody removed from the team gets in until then.

## App images in containers

`ctx.container` can start from an app image (`cellb.containers.<class>.image`, a commit id),
through `imageContainerEngine` of `@statewalker/cellb-containers`
([App images](../../containers/README.md#app-images)).

| Property | Threat | What holds it | Tested by |
|---|---|---|---|
| An image's content is fixed | A ref moved, or a manifest edited, swaps the files a class runs | The image is mounted by commit id only (a ref name or a short id is refused); the image commit is checked against its manifest (parents are its layers, trees as recorded) before it is composed | `test/image-spec.test.ts`, vcs-images' tests |
| A guest cannot change an image | A guest writes into the files other containers of the image read | The image is mounted read-only: the bridge answers every mutation `EROFS` before the FilesApi sees it, and a remote image's serving side answers only reads | `test/image-mount.test.ts`, `test/image-remote.test.ts`, `test/files-volume.test.ts` |
| An image served by another process is read by whoever reaches its socket | A local process connects to the images socket and reads every image | Nothing in the protocol: listen on a Unix-domain socket or a loopback address the host controls | (documented) |

## App images exported as OCI

`@statewalker/cellb-containers/oci` exports an app image as an OCI image layout and pushes it to
a registry ([OCI export](../../containers/README.md#oci-export)).

| Property | Threat | What holds it | Tested by |
|---|---|---|---|
| An exported image is the image commit's content | A manifest edited, or a ref moved, exports other files under the image's name | The image commit is checked against its manifest (`readImage`) before export; every blob is named by the SHA-256 of its bytes, and the registry checks each digest on upload | `test/oci-export.test.ts`, `crane validate` in `test/oci-tools.test.ts` |
| Registry credentials stay out of the layout | A token written next to the image leaks with it | `pushOciImage` takes them as request `headers` and writes nothing | (by construction) |

## Container egress: outbound intercepts

`ctx.container.interceptOutboundHttp` / `interceptAllOutboundHttp` / `interceptOutboundHttps` route
a container's outbound HTTP to a fetcher (an egress gateway, say)
([Outbound intercepts](../../containers/README.md#outbound-intercepts)). On Wasmer this is a
fence: the guest has no other way to the network. On Lifo it is a guard only: Lifo is not a
security boundary, and guest JS can reach its realm's real `fetch`.

| Property | Threat | What holds it | Tested by |
|---|---|---|---|
| Without `enableInternet`, only intercepted HTTP leaves a Wasmer container | A guest reaches a host no intercept names, by name or by IP | Every DNS lookup and TCP connect of the guest goes to the intercept bridge, which has no upstream: other names fail (`ENOTFOUND`), other connections are refused (`ECONNREFUSED`) | `packages/containers/test/outbound-intercepts.test.ts` (Node), `packages/containers/e2e-browser/outbound.spec.ts` (Chromium) |
| DNS leaks nothing | A guest exfiltrates data in DNS queries for names of its choosing | A name resolves only when an intercept covers it, and then to a local address (198.18.0.0/15): no query leaves. Stricter than workerd, whose sidecar resolves every name | `test/outbound-intercepts.test.ts`, `test/outbound-conformance.test.ts` (the recorded divergence) |
| Intercepts open no path to the host's network | Registering an intercept, or `enableInternet` with one, gives the guest the host's network | The bridge gets an upstream only for a container started with `enableInternet` on an engine with `egress: "host"` (unchanged). An engine without egress still refuses `enableInternet` | `test/outbound-intercepts.test.ts` ("an engine without egress…", "with enableInternet…") |
| A fetcher sees where the guest connected | A guest connects to an intercepted host, then names another in its `Host` header or request target, steering a fetcher that routes by URL | The request's URL is built from the destination the intercept matched (the name the guest resolved, or the IP it dialled); `Host` and absolute targets are ignored | `test/outbound-rules.test.ts` ("the URL is where the guest connected…") |
| HTTPS is decrypted only by an HTTPS intercept, and only with the container's trust | A guest's TLS to an HTTP intercept is read as plaintext, or HTTPS is decrypted without the container trusting it | A TLS ClientHello is answered only for an address an HTTPS intercept covers (otherwise the connection closes), with a certificate for the dialled host from the engine's in-memory CA (its key is not extractable). A guest that does not trust the CA fails the handshake: nothing reaches the fetcher | `packages/containers/test/outbound-intercepts.test.ts` ("a guest that does not trust the CA…"), `test/outbound-tls.test.ts` |
| An engine that cannot intercept does not run a container unfenced | An engine ignores the spec's intercepts, and their traffic goes to the real host | `createContainer` destroys a started container whose handle has no `intercept()` while intercepts are registered, and fails the start | `packages/cellb/test/p60-containers.test.ts` |
| Lifo's intercepts are not a security boundary | Hostile guest JS calls the realm's real `fetch` and bypasses the intercepts and the guard | Nothing in Lifo: run code you do not trust in Wasmer | (documented) |

## Container capabilities: files, fetch and rpc

`ctx.container.start({ capabilities: { files, fetch, rpc } })` gives a container's guest what the
light container's capabilities give it, and nothing else
([Capabilities](../../containers/README.md#capabilities)): `files` are FilesApi mounts, `fetch` and
`rpc` are outbound intercepts. The policy is in the capability objects the caller passes. The
fences are the intercepts' and the mounts' (above): on Wasmer they hold against hostile code, on
Lifo they are a guard only.

| Property | Threat | What holds it | Tested by |
|---|---|---|---|
| Without a `fetch` capability the guest has no network | A guest given capabilities (or none) reaches a host over HTTP, HTTPS or by name | With `capabilities`, `enableInternet` is refused, and only the capabilities' intercepts are added: with neither `fetch` nor `rpc`, none; other names do not resolve and other connections are refused | `packages/cellb/test/p60-container-capabilities.test.ts` ("without fetch or rpc…", "capabilities and enableInternet…"), `packages/containers/test/capabilities.test.ts` ("without a fetch capability…", Wasmer and Lifo), `packages/containers/e2e-browser/capabilities.spec.ts` (Chromium) |
| With `fetch`, every HTTP and HTTPS request goes to it | A guest's request bypasses the gateway the caller passed | `fetch` is the intercept of `*` for HTTP and HTTPS (HTTPS terminated in the engine on Wasmer); nothing else gives a container an upstream | `test/capabilities.test.ts` ("fetch: the guest's HTTP and HTTPS…"), `e2e-browser/capabilities.spec.ts` |
| An `rpc` capability is reachable at its hostname, and nothing else is | A guest calls a method the service did not mean to expose (`constructor`, `toString`, `__proto__`, `then`, a field), another service, or reaches the network through `rpc` | One intercepted hostname (`capabilities.internal`) answers `POST /<service>/<method>` only for a service in the map and a function on it that is not an `Object.prototype` name or `then`; everything else is 404. `rpc` adds no other intercept | `packages/cellb/test/p60-container-capabilities.test.ts` ("nothing but the services' own methods…"), `test/capabilities.test.ts` ("rpc: a service is reachable…"), `e2e-browser/capabilities.spec.ts` |
| A start's capabilities do not outlive its container, nor go missing | A later start, or another caller of the object, inherits a gateway or a service it was not given; a start with capabilities joins a container started without them | The capabilities' intercepts and volumes go with one start's spec, not with the object's registered intercepts; `start({ capabilities })` while the container runs or starts is refused | `packages/cellb/test/p60-container-capabilities.test.ts` ("a start's capabilities hold for that container only…", "capabilities go only to the start that starts the container…") |
| A `files` mount reaches only its FilesApi, and a read-only one changes nothing | The guest reads or writes outside the mount, above its `root`, or into a read-only layer | Each mount is registered in the host's mounts as its own volume (paths that climb out answer `EACCES`, a `root` is enforced by `rootedFilesApi`), read-only ones refuse every change before the FilesApi sees it; the volume is released with the container | `packages/containers/test/volumes.test.ts`, `test/capabilities.test.ts` ("files: …"), `e2e-browser/capabilities.spec.ts`, `test/files-volume.test.ts` |
| An engine that cannot map a capability does not run without it | A capability is silently dropped (files missing, or traffic meant for a gateway sent elsewhere) | `start` refuses a capability the engine does not list in `container.capabilities`; engines that cannot mount FilesApis refuse `volumes`; a handle without `intercept()` is destroyed while capabilities' intercepts are in force | `packages/cellb/test/p60-container-capabilities.test.ts` ("refuses a capability…", "an engine whose handle cannot intercept…"), `packages/containers/test/volumes.test.ts` |

## What breaks

- **A public endpoint mounted on `cellsHttpHandler` lets clients address any object directly** with
  `x-cellb*` headers. Mount `runtime.fetch` (or `CellRouter.ingress`, which strips those headers) on
  public ingress, and `cellsHttpHandler` only on internal links. `installProjectRouter` strips them
  (in any letter case) from the pages' requests and sockets before they reach the shards. This
  protects against what a page sends, but not against a hostile page, because the router trusts
  every same-origin page. Any of them can attach a handler of its own (webrun-http-browser's
  adapter), claim a shard's slot, and send it requests with any headers. Serve only code you trust
  on the origin.
- **A loaded Worker on a browser site without `isolateScript` is not isolated at all.** It shares
  the project's realm and module registry. Pass `isolateScript` (the package ships
  `@statewalker/cellb/isolate-worker`) whenever loaded code is not your own.
