# Dynamic Workers (Worker Loader)

A `worker_loaders` binding runs code that is handed over at run time.
`env.LOADER.get(id, () => ({ compatibilityDate, mainModule, modules, env, … }))` returns a Worker
whose entrypoints the caller uses as stubs. CellB runs each loaded Worker in a realm of its own
on Node, and in a browser when the runtime instance has an `isolateScript` (see the table below).

```jsonc
{
  "name": "dynamic-worker-tails",
  "main": "index.js",
  "compatibility_date": "2026-01-01",
  "worker_loaders": [{ "binding": "LOADER" }]
}
```

```js
import { WorkerEntrypoint } from "cloudflare:workers";

const WORKER_ID = "hello-v1";
const WORKER_MAIN = "worker.js";
const WORKER_SOURCE = `
  export default {
    fetch() {
      console.log("hello from loaded code");
      return new Response("Hello from a Dynamic Worker!\\n");
    }
  };
`;

export class DynamicWorkerTail extends WorkerEntrypoint {
  tail(events) {
    for (const event of events) {
      for (const log of event.logs) {
        console.log(`dynamic-worker-tail: ${log.message.join(" ")}`, {
          workerId: this.ctx.props.workerId,
          level: log.level,
        });
      }
    }
  }
}

export default {
  fetch(request, env, ctx) {
    const worker = env.LOADER.get(WORKER_ID, () => ({
      compatibilityDate: "2025-01-01",
      mainModule: WORKER_MAIN,
      modules: { [WORKER_MAIN]: WORKER_SOURCE },
      tails: [
        ctx.exports.DynamicWorkerTail({
          props: { workerId: WORKER_ID },
        }),
      ],
    }));
    return worker.getEntrypoint().fetch(request);
  },
};
```

This is celld's `dynamic-worker-tails` example ([conformance/celld-examples/dynamic-worker-tails](../../conformance/celld-examples/dynamic-worker-tails/index.js)),
copied unchanged and run by the conformance suite on Node and in Chromium. The loaded Worker's
`console.log` output reaches the Tail Worker named in `tails`.

## Where a loaded Worker runs

| Host | Realm |
|---|---|
| Node (`loadProject`, `loadNodeProject`) | a worker thread per loaded Worker, always |
| Browser, with `isolateScript` | a Dedicated Worker per loaded Worker (`@statewalker/cellb/isolate-worker`) |
| Browser, without `isolateScript` | the realm of the project's worker, not isolated |

Whether a loader sets `isolateScript` for you depends on the entry point:

| Entry point | Loaded Workers isolated by default? |
|---|---|
| `loadProject` from `@statewalker/cellb/node` | yes, a worker thread each |
| `loadNodeProject` | yes, a worker thread each |
| `loadProject` from `@statewalker/cellb/browser` | yes, a Dedicated Worker each (the package's isolate worker); `isolateScript: false` turns it off |
| `browserProjectRuntime` (also with `site`) | no: only with `isolateScript` |
| `startProjectShards`, `joinProjectShards` | no: only when the shard worker calls `serveProjectShard({ isolateScript })` |
| `createProjectRuntime` | no: only when the host adapter passes `isolatedModules` (the loaders above do) |

In its own realm, a loaded Worker does not see the project's globals, and its `env` holds only what
its `WorkerCode` declares. Plain values are copied, and bindings become stubs whose calls go back to
the parent runtime instance. [Security & isolation](../security.md) explains what this isolation does and
does not protect.

## Memory limit

On Node, a loader can limit the memory of each Worker it loads, as workerd's
`workerLoader.limits.memoryMb` does:

```jsonc
{ "worker_loaders": [{ "binding": "LOADER", "limits": { "memory_mb": 128 } }] }
```

The limit is in MiB, at most 3584, and counts the Worker's heap, its ArrayBuffers and its Wasm
memories; garbage does not count. A Worker over it ends alone: its calls reject with workerd's
`Worker has exceeded memory limit.`, and the project and its other Workers go on. The next
`get(id)` loads the code again; a handle or entrypoint taken before keeps failing. Facets of its
classes start again over their storage.

`0` means no limit. Without `limits.memory_mb`, the limit is the environment variable
`WORKERD_ISOLATE_MEMORY_MB`, and none when that is not set. A Worker without a limit that fills its
memory can end the whole process, in workerd as in CellB, so set one for code you do not trust.

The first limited Worker takes `--max-old-space-size` back from V8 for the whole process: the main
thread keeps its heap and loaded Workers without a limit get the same size, but other threads
the program starts later get Node's default heap. Give those their own `resourceLimits`.

CellB stops code that never yields later than workerd does, at about 512 MiB above the limit: plan
the machine's memory for it. A browser and Bun apply no limit, and the project's `warnings` say so
([Gaps](../gaps.md#other-gaps)).

## What a loaded Worker can do

- Modules can be source code (`js`), CommonJS (`cjs`), `text`, `json`, `data` bytes (an
  `ArrayBuffer` as the default export) or `wasm` bytes (or a compiled `WebAssembly.Module`). A
  module given as a string is source code, and its name must end with `.js`, as on workerd: any
  other name is refused with workerd's `TypeError` (`Module name must end with '.js' or '.py' …`),
  which for `.ts`, `.tsx` and `.jsx` suggests bundling with `@cloudflare/worker-bundler`. An
  object naming no kind or more than one is refused too (`Each module must contain exactly one of
  …`). A CommonJS module runs as on workerd: not in strict mode unless it says so, with `this` as
  `module.exports`, and an import of it gives `module.exports` as the default export.
- `globalOutbound: null` makes its global `fetch()` throw; a Fetcher as `globalOutbound` receives
  its fetches instead.
- Its `ctx.exports` holds its own entrypoints, its default export too (`ctx.exports.default`);
  `getEntrypoint(name, { props })` passes `props` to `ctx.props`, and
  `getDurableObjectClass(name, { props })` gives them to each facet made of the class. A response
  it answers without a status text reaches the caller with workerd's reason phrase
  (`404 Not Found`), and headers the caller cannot change, as across any Worker boundary.
- Its `compatibilityDate` and `compatibilityFlags` are its own, as on workerd: they decide
  `nodejs_compat` and `nodejs_compat_v2` (its `process`, `Buffer`, `global`, `setImmediate` and
  `clearImmediate`, and its `node:*` modules; a browser has no `setImmediate` or `clearImmediate`
  for it), `nodejs_als` (`node:async_hooks` alone; on Node the thread's own modules, in a browser
  CellB's polyfills: [Gaps](../gaps.md)), the flags its `Request` and `fetch()` read
  (`cache_option_enabled`: a `RequestInit`'s `cache` is refused without it; the methods, `cache`
  modes, `redirect: "error"` and bodies of [Workers](workers.md)), `enhanced_error_serialization`
  (how the errors it returns and throws cross to its caller), `spec_compliant_dispatch_exceptions`
  (its listeners' exceptions reported at its own global scope, or propagated) and
  `bind_asynclocalstorage_snapshot_to_request` (each call into it is a request of its own; in a
  browser realm without an isolate, its loader's, [Gaps](../gaps.md)), on a site too
  ([cellb.dev#554](https://github.com/statewalker/cellb.dev/issues/554)). A Fetcher it calls (a
  service binding or a Durable Object stub its loader gives it, one a call returns, its own
  `ctx.exports`) builds the request and follows its redirects under them too, as workerd's
  Fetcher does in the calling isolate (`fetch_redirect_error`,
  `strip_authorization_on_cross_origin_redirect`, methods, `cache`;
  [cellb.dev#609](https://github.com/statewalker/cellb.dev/issues/609)); what its loader's
  Fetchers and entrypoints throw reaches it of its class (a `TypeError`, a `DOMException`), with
  none of the host's frames in its stack.
- Functions, `RpcTarget`s and stubs pass by reference into and out of it (in `env`, `props`,
  arguments and results), as on workerd. celld refuses them. `stub.dup()` gives another stub of
  the same value, released on its own.
- `Request`, `Response`, `Headers` and `ReadableStream` values cross in arguments and results, as
  on workerd. A body streams across when the receiver reads it, over a port of its own; one the
  receiver cancels, or drops and is collected, is cancelled on the side that sent it. An answer
  keeps the length of its body where it is known, so a server sends it with its
  `Content-Length`, and one made with `encodeBody: "manual"` its encoded bytes, as on workerd:
  its caller reads a `fetch()` answer decoded and a Response an RPC method returns as those
  bytes, and a server sends either on as they are
  ([cellb.dev#574](https://github.com/statewalker/cellb.dev/issues/574)).
- `abortIsolate(reason)` of `cloudflare:workers` ends its isolate, as on workerd: the call rejects
  with `internal error; reference = …`, so do the calls in flight, and the next `get()` of the
  same id loads the code again. In a loaded Worker that runs in the project's realm (a browser
  without `isolateScript`), there is no isolate to end, and the call only throws.
- `import()` resolves against its own modules, as on workerd: a specifier is a module's whole name
  (which may be a URL) or a path relative to the importing module, and may be computed at run
  time. This holds also for an `import()` in code built with `Function` (or `AsyncFunction` and
  the generator constructors): on Node through the isolate thread's module hooks (Node 22.15 and
  later), in a browser isolate through its function constructors, which route such an `import()`
  to the loaded Worker's modules. A loaded Worker in the project's own realm (a browser without
  `isolateScript`) resolves such an `import()` against the realm's URL, and code `eval` builds is
  not routed anywhere.
- Its realm's globals are its own to replace: `postMessage` (the isolate keeps its own channel to
  the parent runtime instance), and getter-only ones such as `navigator` and `location` are writable, as on workerd, and `Uint8Array` has `toBase64`,
  `fromBase64`, `toHex` and `fromHex` where the engine lacks them (Node 22).
- A call's result is an RpcPromise: `stub.a().b()` sends `b` before `a()` settles.
- Its Durable Object classes run inside its realm as facets ([Durable Object
  facets](durable-object-facets.md)).
- An uncaught exception in it is logged, and it keeps running.

## How it is checked

celld's `dynamic-worker-tails` and `facets` examples, CellB's `isolation-api` and `runtime-api`
projects, and workerd's own Worker Loader tests (`wd-worker-loader`), on Node and in Chromium.

## What breaks

- **Python modules (`py`, a string named `.py`) do not run.** CellB has no Python.
- **Hop-by-hop request headers (`Connection`, `TE`, `Keep-Alive`) do not reach it**, because a
  fetch into a loaded Worker crosses as HTTP/1.1. A WebSocket upgrade is the exception. It crosses
  on a channel of its own with all its headers, so a loaded Worker or its facet can accept
  WebSockets, as partyserver does in `test/p36-partyserver.test.ts`. A 101 answer hands the parent runtime instance
  the socket's own MessagePort, so its frames go straight to the isolate and open sockets do not
  use up the isolate's multiplexed ports (4,096 at most by default, which
  `globalThis.__cellbMaxPorts` overrides). When the runtime instance closes, the isolate's sockets are closed with
  code 1001 before the isolate ends. [Benchmarks](../../bench/README.md) has the numbers.
- **`inheritGlobalOutbound` is missing** ([Gaps](../gaps.md)). `WorkerCode.limits` (CPU time,
  subrequests) is ignored: limits per object are out of scope.
- **On a site, the `node:*` modules loaded code imports are the project's**: those its
  `nodejs_compat` serves (`createProjectSite`'s `nodeCompat`), whatever the code's own
  `compatibilityFlags`, which decide its globals. Its `structuredClone()` and `WebSocketPair`
  attachments, in every loader, serialize errors legacy ([Gaps](../gaps.md#other-gaps)).
- **Stubs do not cross to another node.** Arguments to an object owned by another tab, worker or
  peer are V8-serialized, and a function, `RpcTarget` or stub among them is refused with
  `DataCloneError: Functions, RpcTargets and stubs cannot be sent to another node: …`.
