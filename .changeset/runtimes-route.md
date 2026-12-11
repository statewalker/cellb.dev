---
"@statewalker/cellb": minor
---

**App runtimes at `/runtimes/<user>/<name>/` in the fragment host** (#443). A new `appRuntime: { fragment, binding }` option of `createFragmentHost` (Node and Bun) and of `joinFragmentShards` (browser) names the app-runtime class, a Durable Object binding of one of the host's fragments. A request to `/runtimes/<user>/<name>/{path}`, HTTP or a WebSocket upgrade, then goes straight to `idFromName("<user>/<name>")` of that class at `/{path}`, with no router Durable Object in between.

- **Nothing else is reachable there.** The name is always two decoded path segments. An empty segment, `..`, an escaped `/`, a host without `appRuntime`, or a binding the fragment does not declare answers 404. While the fragment is disabled, the route answers 503.
- **In a browser**, the ServiceWorker's router sends `<basePath>runtimes/…` to the fragment host's shard pool, so no project of the router may be named `runtimes`.
- New exports from `@statewalker/cellb/node`: `RUNTIMES_PREFIX`, `runtimePath` and the `AppRuntimeRoute` type.
