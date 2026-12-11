---
"@statewalker/cellb": minor
---

**Breaking: the fragment host routes no URL path; routing is the client's Worker, as on workerd** (#447). Before, CellB answered `/fragments/{id}/…`, `/runtimes/<user>/<name>/…` (0.25.0) and `/peers/{peerId}/…` itself, so the same client code saw other URLs on CellB than on workerd.

- **Ingress.** `createFragmentHost({ ingress })` (Node, Bun) and `joinFragmentShards({ name, ingress })` (browser) name the fragment whose Worker takes every request, with its URL unchanged, as a workerd socket names a service. That Worker reaches the other fragments through service bindings and their objects through `getByName`. Without an ingress, a request answers 404; while it is disabled, 503. The same fixtures answer alike on real workerd, CellB on Node and Bun, and in Chromium.
- **No anchor Durable Object.** A fragment needs no `FRAGMENT` binding. A service binding runs its target in the caller's runtime (every browser shard holds every fragment), so `fetch` with a WebSocket upgrade also works through a binding between browser shards.
- **Links between hosts.** A route is the other host's link endpoint, `{ host: "url:<endpoint>" }`, at whatever path the embedder mounts `serveLink`; the fragment travels in a header. `serveLink` answers service calls only.
- **Browser.** The ServiceWorker router has no fragment, runtime or peer paths. The pool is a project of the router under the `name` the pages give it (its root project gives exactly workerd's URLs), and the router answers 404/503 for the pool's ingress from the tabs' tables. The fragments' OPFS storage keeps its names, so existing data is found again.
- **Removed:** `appRuntime`, `peerId`, `remote.peers`, `peer:` routes, `joinFragmentShards`' `basePath`, `peerId`, `peers` and `appRuntime`, `AddFragmentOptions` (`entry`), `HostedFragment.entry`, and the exports `FRAGMENTS_PREFIX`, `FRAGMENT_BINDING`, `RUNTIMES_PREFIX`, `runtimePath` and `AppRuntimeRoute`.
