# Host description

`hostDescription()` (from `@statewalker/cellb`) returns a JSON document that says what a CellB
host supports: the binding kinds of `wrangler.jsonc`, the compatibility flags it acts on, and
limits where they are known. The fragment platform serves it at `/.well-known/host.json` (and
`/peers/{peerId}/.well-known/host.json` through HTTPeers) to check a fragment's required bindings
before it installs it; CellB only produces it.

```ts
import { hostDescription } from "@statewalker/cellb";

const description = await hostDescription({
  runtime: "cellb-node", // or "cellb-browser"
  host: { ai, containers, services, loadModules }, // what the host's projects get
});
```

```json
{
  "$schema": "https://cellb.dev/schemas/host-description/v1.json",
  "runtime": "cellb-node",
  "version": "0.17.1",
  "bindings": {
    "kv_namespaces": { "supported": true },
    "ai": { "supported": false, "requires": "give the host an OpenAI-compatible `ai`" },
    "hyperdrive": { "supported": false, "requires": "not provided by CellB" }
  },
  "supported": ["vars", "durable_objects", "kv_namespaces", "..."],
  "unsupported": ["ai", "containers", "hyperdrive", "..."],
  "compatibilityFlags": ["delete_all_preserves_alarm", "sqlite_vec", "nodejs_compat", "..."],
  "limits": { "storageQuota": 299892736 }
}
```

- **`bindings`** lists every binding kind CellB knows, supported or not. A kind that depends on
  the host (`ai`, `containers`, `services` to other scripts, `worker_loaders`) is supported when
  the host is given what it needs; `requires` names it otherwise.
- **The same table** (`bindingSupport()`) decides `createProjectRuntime(...).unsupported`, so a
  project's `unsupported` and the description never disagree; `test/p85-host-description.test.ts`
  checks every kind. A configured kind CellB does not provide (`hyperdrive`, `vectorize`, …) is
  listed in `unsupported` too.
- **`compatibilityFlags`** are the flags CellB acts on or needs nothing for; any other flag in a
  project is listed in its `unsupported`.
- **`limits`**: in a browser, the origin's storage quota and use (`navigator.storage.estimate()`).
