# @statewalker/cellb-containers

> Private, not published: use it from the cellb.dev repository (`packages/containers`).

Containers for CellB in browsers and in Node: Cloudflare's `ctx.container` API, as celld runs it
with Docker, backed here by two engines, [Wasmer](https://docs.wasmer.io/runtime/js/) WASIX
sandboxes and [Lifo](https://lifo.sh). A Durable Object of a `containers` class gets a container
that runs Python, PHP, bash or Node-compatible JavaScript next to it, in a tab or in a Node
process, with no Docker daemon.

**Live demos** (both engines, in your browser): [Python in Wasmer containers](https://containers.cellb.dev/python/)
and [an Observable Framework notebook in Lifo containers](https://containers.cellb.dev/notebook/)
([examples/browser-demos](examples/browser-demos)).

## Two engines: Wasmer and Lifo

Both implement the same `ContainerEngine` port, so `ctx.container`, the pools and FilesApi mounts
work the same on either; each runs in a worker of its own.

| | Wasmer (`wasmerContainerEngine`) | Lifo (`lifoContainerEngine`, `/lifo`) |
| --- | --- | --- |
| What it is | WASIX sandboxes ([`@wasmer/sdk`](https://docs.wasmer.io/runtime/js/)) | a Linux-like OS in TypeScript ([`@lifo-sh/core`](https://lifo.sh)) |
| What runs | WASIX packages from the Wasmer registry: Python, PHP, bash, `wasmer/quickjs`, Node-compatible JS (`wasmer/edgejs`, needs JSPI), your own Rust or C | its shell and commands, Node-compatible JS (`node`, `npm`) |
| Isolation | **a sandbox**: no system calls outside WASIX, no access to the page's or the process's JavaScript | **not a sandbox**: guest JS runs in the worker's realm; for code you trust |
| Network | none, but [outbound intercepts](#outbound-intercepts): HTTP and HTTPS to an intercepted address go to its fetcher (HTTPS: TLS terminated in the engine with its own CA, which the container trusts through `SSL_CERT_FILE`); other names do not resolve, other connections are refused (Node and Chromium). With `egress: "host"` and `enableInternet` (Node, a build step), the rest goes to the host's network, unfenced | none, but [outbound intercepts](#outbound-intercepts), HTTP and HTTPS (the guard sees URLs, not TLS); the rest only with `egress: "host"` and `enableInternet` (through the worker's `fetch`: the page's network in a browser). **The guard is not a security boundary**: guest JS can reach the realm's real `fetch` |
| Files | FilesApi mounts (asynchronous host-filesystem bridge) | FilesApi mounts (synchronous client, `Atomics.wait`) |
| Start | ~0.2 s for Python with its worker warm; 0.8–1.5 s for a new worker | ~0.1 s |
| Memory | ~265 MB per Python container in its own worker | ~31 MB per box in its own worker |
| WebSockets into it | — | `getTcpPort().fetch()` upgrades, `containerWebSocket()` |
| Tested in | Node and Chromium | Node and Chromium |
| Demo | [Python in Wasmer containers](https://containers.cellb.dev/python/) | [a notebook in Lifo containers](https://containers.cellb.dev/notebook/) |

Use Wasmer for code you do not trust and for WASIX software (Python, PHP); use Lifo for your own
JavaScript tooling (`npm install`, build steps, a dev server such as Observable Framework's).

Status: experimental. `ctx.container` is built into CellB: give `loadProject` an engine from this
package and objects of a `containers` class with an image under `cellb.containers` get their
container ([CellB in practice](#cellb-in-practice)). It runs on `@wasmer/sdk` 0.19.1 (alpha) with a
small patch, and on [Lifo](https://lifo.sh).

It is an engine beside celld's Docker, not a replacement: only software compiled to WASI/WASIX
runs. The same class runs on celld with its Dockerfile; the python, php and node examples ship
both.

## What is in the package

| Module | What it does |
| --- | --- |
| `engine` | The `ContainerEngine` port and `wasmerContainerEngine(wasmer)`: containers with or without a main process, no egress, a localhost of their own, host mounts, `exec`, `spawn` with streamed stdio, `close()` destroying every container |
| `container` | `createContainer(engine, image)` (re-exported from `@statewalker/cellb/container`, where `ctx.container` lives): Cloudflare's API (`start`, `running`, `monitor`, `destroy`, `signal`, `exec`, `getTcpPort(p).fetch()` / `.connect()`, `setInactivityTimeout`, `interceptOutboundHttp`, `interceptAllOutboundHttp`, `interceptOutboundHttps`), plus `waitForPort`, `spawn`. `provideContainerEngine()` / `containerFor()` for objects outside a runtime with an engine |
| `rpc` | `serveEngine(port, engine)` / `connectEngine(port)`: the engine in a worker, the cells holding a proxy with the same interface |
| `files` | `FilesVolume`: Wasmer's host-filesystem protocol served by any `FilesApi`. `HostMounts` (`add`, `reserve`, `bind`, `remove`), `installHostFiles`, `forwardHostFiles`, `serveHostFiles`: route a guest's filesystem calls to the thread that owns the FilesApi |
| `pool` | `createContainerPool(engine, mounts, { image, size })`: runs custom code, each run in a fresh sandbox with its own FilesApi, env and timeout. `provideContainerPool()` / `containerPool()` reach it from Durable Objects |
| `recycle` | `recyclableEngine(spawn)`: an engine whose instance (a Wasmer client in a worker of its own) is replaced when a guest will not stop |
| `isolated-pool` | `createIsolatedPool({ spawn, image, size })`: one worker per container, prepared ahead of time and terminated after use; `acquire()` returns `ctx.container`'s API, `run()` a one-call form |
| `warm-pool` | `WarmPool<T>`: a dependency-free pool of single-use instances (keeps N ready, replaces on take, queues with timeouts, backs off) |
| `worker` | `serveContainerWorker(endpoint, makeEngine)`: any engine served from a worker; `wasmerWorkerEngine(wasmer, files)` |
| `lifo` | `lifoContainerEngine(lifo, { files, egress, webSocket })`: containers on [Lifo](https://lifo.sh) (shell, `npm`, Node-compatible JS) with no network unless `egress: "host"` and `enableInternet`; WebSockets into the box through `getTcpPort().fetch()`; `webSocket`: the WHATWG class the box's own sockets use; `syncHostFiles` mounts a FilesApi through synchronous hooks. For trusted code only: Lifo is not a security boundary (see Isolation) |
| `images` | App images (layers as git commits): `imageContainerEngine(engine, { images, mounts })` starts a spec's `image` (a commit id) with the image's files read-only at its `mountPath` and its config as the spec; `gitImages(history)`, `remoteImages(port)` / `serveImages(port, images)` (an image held by another thread or process), `messagePortOverBytes(duplex)`, `imageContainerSpec(config, mountId)` ([App images](#app-images)) |
| `oci` | App images as OCI: `exportImageOci(history, imageCommit, layout)` writes an OCI image layout on a FilesApi (one gzip tar per layer, written by `git archive`'s tar writer; reproducible digests), `pushOciImage(layout, { registry, repository })` pushes it with the OCI distribution API over `fetch` ([OCI export](#oci-export)) |
| `volumes` | `volumeContainerEngine(engine, { mounts })`: an engine that mounts a spec's `volumes` (FilesApis: the `files` capability of `ctx.container.start({ capabilities })`), each registered in `mounts` while its container runs; `rootedFilesApi(files, root)` ([Capabilities](#capabilities)) |
| `websocket` | `containerWebSocket(container, port)`: a WHATWG `WebSocket` class whose sockets reach a container's server (an upgrade through `getTcpPort(port).fetch()`, answered with 101 and a `MessagePort`, as in `@statewalker/webrun-http-browser`); the Lifo engine supports it |

```js
import { Wasmer } from "@wasmer/sdk/node"; // or "@wasmer/sdk/browser"
import { createContainer, wasmerContainerEngine } from "@statewalker/cellb-containers";

const engine = wasmerContainerEngine(new Wasmer());
const c = createContainer(engine, {
  packages: ["python/python"],
  files: { "server.py": SERVER },
  entrypoint: ["python", "/workspace/server.py"],
});
await c.start();
await c.waitForPort(8080);
const res = await c.getTcpPort(8080).fetch("http://container/hello");
```

## Examples

The python, php and node examples are CellB projects with the Dockerfile celld would build from
the same source; pool is a CellB project without one, and files is a host script.

| Example | Container | Runs on |
| --- | --- | --- |
| [`examples/python`](examples/python) | A stdlib HTTP server per cell (`python/python`) | Node 22+, Chromium |
| [`examples/php`](examples/php) | PHP's built-in server (`php/php-32`) | Node 22+, Chromium |
| [`examples/node`](examples/node) | A `node:http` server in `wasmer/edgejs`, Node-compatible JavaScript in WASIX | Node 24+, Chromium 137+ (WebAssembly JSPI) |
| [`examples/files`](examples/files) | A host script: a composite FilesApi (read-only, filtered `/input`, writable `/output`) mounted for a Python analysis | Node 22+ |
| [`examples/pool`](examples/pool) | A Durable Object per workspace runs code it is sent on the host's pool, against its own FilesApi | Node 22+, Chromium |

In a project, the object's code is celld's:

```js
export class PyRunner extends DurableObject {
  async fetch(request) {
    const c = this.ctx.container; // celld: Docker; cellb: the engine the host gives it
    if (!c.running) await c.start();
    return c.getTcpPort(8080).fetch(request);
  }
}
```

its `wrangler.jsonc` adds CellB's image next to celld's `containers` entry:

```jsonc
"containers": [{ "class_name": "PyRunner", "image": "./Dockerfile" }],
"cellb": { "containers": { "PyRunner": {
  "packages": ["python/python"],
  "files": { "server.py": "./server.py" },
  "entrypoint": ["python", "/workspace/server.py"]
} } }
```

and the host gives the runtime an engine:

```js
const engine = wasmerContainerEngine(new Wasmer());
const project = await loadProject(dir, { containers: engine });
```

Packages known to run with the SDK 0.19.1: `python/python`, `php/php-32`, `php/php`, `wasmer/bash`,
`wasmer/edgejs` (JSPI). Packages published as zstd-compressed WEBC (`sharrattj/coreutils`,
`wasmer/winterjs`, `sqlite/sqlite`) fail to load with this SDK.

## Running custom code: the pool

A pool runs code it is given (an agent's tool call, a user's script) in containers, each run
against a FilesApi chosen for that run:

```js
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { createContainerPool, HostMounts, installHostFiles, wasmerContainerEngine } from "@statewalker/cellb-containers";

const mounts = new HostMounts();
installHostFiles(mounts); // on the engine's thread; or forwardHostFiles(port) to the FilesApis' thread
const pool = createContainerPool(wasmerContainerEngine(new Wasmer()), mounts, {
  image: { packages: ["python/python"] },
  size: 4, // sandboxes kept started, and the most runs at once
});

const files = new MemFilesApi(); // any FilesApi: a composite view, a durable store, ...
const result = await pool.run({
  argv: ["python", "-c", code],
  files, // at /data in the guest, for this run only
  env: { USER_ID: "u-42" },
  timeoutMs: 10_000,
});
// { exitCode, stdout, stderr, timedOut, ms }
```

From a Durable Object, through a pool the host provided by name
([`examples/pool`](examples/pool)):

```js
import { containerPool } from "@statewalker/cellb-containers/pool";

export class Workspace extends DurableObject {
  files = new MemFilesApi(); // this cell's files
  async fetch(request) {
    const result = await containerPool("python").run({
      argv: ["python", "-c", await request.text()],
      files: this.files,
      timeoutMs: 10_000,
    });
    return Response.json(result);
  }
}
```

What a run cannot see, by construction rather than by cleaning up:

- **Another run's guest state.** Every run gets a sandbox nobody used before, started ahead of
  time, and the sandbox is destroyed when the run ends: nothing a run leaves in `/workspace`,
  `/tmp`, its environment or its processes reaches the next run.
- **Another run's files.** A run's FilesApi is bound to its sandbox's mount only while the run
  lasts, through a fresh volume (no host-side buffers carry over), and unbound when it ends.
- Tested: run A writes to `/workspace`, `/tmp` and its FilesApi with `SECRET` in its env; run B,
  with another FilesApi, sees none of it, and neither FilesApi gets the other's files; in
  `examples/pool`, two cells never see each other's files (Node and Chromium).

A warm sandbox costs about 100 MB (Python), so `size` is a memory budget too.

### Isolated pools: one worker per container

`createIsolatedPool` keeps each container in a worker of its own, prepared ahead of time; a request
takes one (or waits for one), and the container is terminated with its worker after use, which
gives its memory back at once and stops anything still running in it. It works with any engine
served from a worker: Wasmer and [Lifo](https://lifo.sh) today, behind one contract test suite.
[Isolated pools](docs/isolated-pools.md) has the measurements, the API and how it maps to
Cloudflare's, the runtimes compared (Wasmer, Lifo, almostnode) and the pool libraries considered.

A container can also run several scripts at once (`slots`): with `isolation: "sandbox"` each script
gets a fresh sandbox in the worker's Wasmer client, verified isolated (its own FilesApi, `/tmp`,
`/workspace`, env), so different callers share workers; with `isolation: "shared"` scripts share a
sandbox and a worker is bound to one capabilities key. QuickJS costs about 20 MB per extra script
and scales to about two scripts per core; Lifo runs one at a time
([Several scripts per container](docs/isolated-pools.md#several-scripts-per-container)).

### Layered files: install once, run read-only

A build container with egress (`wasmerContainerEngine(wasmer, { egress: "host" })` in Node, or
`lifoContainerEngine(lifo, { egress: "host" })` in browsers and Node; trusted steps only) runs
`npm install` into a writable FilesApi; that FilesApi is then a read-only base layer under every
run, each run adding its own writable layer (`CompositeFilesApi`, or `cow` for copy-on-write), as
Docker builds and runs images. [Layered files](docs/layered-files.md).

[Observable Framework](docs/observable-framework.md) installs and builds sites this way in Node
and in Chromium: one build step with egress, then site builds with no network, about 5 to 6 s
each. Its preview runs with live reload, through a WebSocket into the container; the
[notebook demo](examples/browser-demos) edits and previews a notebook in one
browser tab.

### Runaway code

A timeout kills the run. A guest that makes system calls (I/O, `sleep`) stops then. A guest in a
pure compute loop (`while True: pass`) never yields to the runtime: kill() does not reach it, its
thread keeps a Wasmer worker at 100% CPU after its sandbox is destroyed, and `wasmer.close()`
never returns (measured). For untrusted code, give the pool a recyclable engine: the Wasmer client
runs in a worker of its own, and on a timeout the pool replaces it; the old worker is terminated,
runaway thread included, once its other runs end.

```js
const engine = recyclableEngine(() => {
  const worker = new Worker(new URL("./engine-worker.js", import.meta.url)); // serveEngine + forwardHostFiles
  // ...pass it a port for the engine and one for files (serveHostFiles(port, mounts) here)
  return { engine: connectEngine(enginePort), terminate: () => worker.terminate() };
});
const pool = createContainerPool(engine, mounts, { image, size: 4 });
```

Tested: after a runaway loop times out, the process's CPU over the next 2 seconds is back to idle
(under 600 ms, against about 2,000 ms while the loop spins) and the next run is served
(`test/pool-recycle.test.ts`).

## App images

An **app image** is the files a container starts from, as a stack of layers, each layer a git
commit, the image a commit whose parents are its layers and whose tree holds `image.json`
([ADR app-images-as-git-layers](https://github.com/statewalker/statewalker-root/blob/main/subjects/ai-harness/adr/2026-12-16-app-images-as-git-layers.md);
the git side is `@statewalker/vcs-images`). The `images` module (`@statewalker/cellb-containers/images`)
starts containers from them:

```js
import { HostMounts, installHostFiles } from "@statewalker/cellb-containers";
import { gitImages, imageContainerEngine } from "@statewalker/cellb-containers/images";

const mounts = new HostMounts();
installHostFiles(mounts); // or serveHostFiles(port, mounts) for an engine in a worker
const engine = imageContainerEngine(wasmerContainerEngine(wasmer), {
  mounts,
  images: gitImages(history), // a vcs-core History holding the image and its layers
});
const c = createContainer(engine, { packages: [], image: imageCommitId });
await c.start(); // the image's files at /app, read-only; its entrypoint + cmd running
```

In a project, a class names the image in its manifest, and `loadProject(dir, { containers: engine })`
gives its objects `ctx.container` started from it:

```jsonc
"cellb": { "containers": { "App": { "image": "<image commit id>" } } }
```

- **Mounted by commit id.** `image` must be a full commit id (40 or 64 hex digits); a ref name is
  refused, so the content cannot change under a running class. `gitImages` checks the image
  (`readImage`: its parents are the manifest's layers, each layer's tree the manifest's) before
  composing it.
- **Read-only, at `mountPath`.** The layers are composed with OCI's whiteout rules into one
  read-only FilesApi, registered in `mounts` with `readOnly` and mounted at the manifest's
  `mountPath` (default `/app`). Every write answers `EROFS`. The mount is released with the container.
- **The config fills the spec.** `cmd` is appended to `entrypoint` (Docker's ENTRYPOINT and CMD),
  `env`, `workdir` and `packages` become the `ContainerSpec`'s. The class's own keys extend the
  image: its packages are added, its `env` merged over the image's, and an explicit `entrypoint`
  replaces the image's whole command (`docker run --entrypoint`). `imageContainerSpec(config, id)`
  is that mapping on its own.
- **Lost, as git cannot hold them:** empty directories, owners, setuid and other mode bits.

### An image held by another process

The shared-memory bridge answers a blocked guest through a `SharedArrayBuffer`, which cannot cross
a socket. Its host side therefore stays in the guest's process (`HostMounts`), and reaches an image
held elsewhere through an asynchronous protocol on a `MessagePort`: `serveImages(port, images)` on
the side that holds the git objects, `remoteImages(port)` on the guest's side. It carries
webrun-files-rpc's FilesApi calls (reads only: the serving side refuses every write with `EROFS`)
as plain values, so the port can be a `MessageChannel`'s, a worker's, or a socket's. Between Node
processes, `@statewalker/vcs-utils-node`'s `connectSocketPort` / `listenSocketPorts` turn a socket
into a port carrying its bytes, and `messagePortOverBytes(duplexOverPort(port))` carries the
messages over them (MessagePack frames):

```js
// the process holding the images
await listenSocketPorts({ port: 9500 }, (socketPort) => {
  const call = duplexOverPort(socketPort);
  socketPort.start();
  serveImages(messagePortOverBytes(call), gitImages(history));
});

// the guest's process
const socketPort = await connectSocketPort({ port: 9500 });
const call = duplexOverPort(socketPort);
socketPort.start();
const engine = imageContainerEngine(wasmerEngine, {
  mounts,
  images: remoteImages(messagePortOverBytes(call)),
});
```

The socket is not authenticated: whoever reaches it can read every image the serving side opens.
Listen on a Unix-domain socket or a loopback address.

## OCI export

An app image (layers as git commits, `@statewalker/vcs-images`) can be exported as an
[OCI image layout](https://github.com/opencontainers/image-spec/blob/main/image-layout.md) for
runtimes that need a real image (Docker, Cloudflare Containers), and pushed to a registry
(`@statewalker/cellb-containers/oci`; ADR app-images-as-git-layers, section 3):

```js
import { exportImageOci, pushOciImage } from "@statewalker/cellb-containers/oci";

// any FilesApi: a directory in Node, OPFS in a browser, memory
await exportImageOci(history, imageCommit, layout, { ref: "1.0" });
await pushOciImage(layout, { registry: "https://registry.example.com", repository: "team/app", ref: "1.0",
  headers: { authorization: `Bearer ${token}` } });
```

- **The layout** holds `oci-layout`, `index.json` (the manifest named by `ref`, other tags kept)
  and `blobs/sha256/`. It is derived data: delete it and export again from the git objects.
- **Each layer is one gzip tar**, written with `git archive`'s tar writer (vcs-commands): exactly
  the entries of `git ls-tree -r` of the layer's tree, in tree order, placed under the image's
  `mountPath` (`app/…` by default, as cellb mounts it, so the manifest's entrypoint names the same
  paths under Docker), files 0644 or 0755 (`tar.umask` 022), symbolic links as links, uid and gid
  0, every entry's mtime the layer commit's committer time. Whiteouts (`.wh.<name>`,
  `.wh..wh..opq`) are already OCI's files and pass through. No directory entries: runtimes create
  parents. Empty directories, owners and setuid bits are not kept (git cannot hold them).
- **The config** maps `entrypoint`, `cmd`, `env` (as `K=V`) and `workdir` onto OCI's `Entrypoint`,
  `Cmd`, `Env` and `WorkingDir`; `created` is the image commit's committer time, the platform
  `linux/amd64` unless `platform` names another, and the manifest records the image commit as
  `org.opencontainers.image.revision`.
- **Reproducible:** the same image always gives the same digests (with one gzip implementation:
  `CompressionStream` in Node and in browsers may differ in their gzip bytes; the layers' diff_ids,
  digests of the uncompressed tars, never vary). Digests are computed while streaming (vcs-utils'
  SHA-256); no layer is held whole in memory.
- **Push:** each blob the registry lacks is uploaded in chunks (`POST`, `PATCH` per chunk, `PUT`
  with its digest), then the manifest is `PUT` under its tag; blobs the registry has are skipped.
  `headers` go with every request (a registry's token); the token flow (`WWW-Authenticate`) is the
  caller's.

Checked by the native tools in CI (`containers-oci`): native git and GNU tar list the layers,
skopeo loads the layout, Docker runs the image with its entrypoint (and applies the whiteouts),
and a real registry takes the push, which crane validates and Docker pulls and runs.

## Outbound intercepts

Cloudflare's outbound intercepts on `ctx.container` (and on any `createContainer`): a container's
HTTP to an address goes to a `Fetcher` (a `WorkerEntrypoint`, a Durable Object stub, any object
with `fetch(request)`) instead of the network.

```js
await ctx.container.interceptOutboundHttp("api.example.com", env.GATEWAY);
await ctx.container.interceptOutboundHttp("10.0.0.0/8", ctx.exports.Internal({ props: { tenant } }));
await ctx.container.interceptAllOutboundHttp(env.GATEWAY); // everything else on port 80
await ctx.container.start(); // enableInternet: false: nothing else leaves
```

- **Addresses**: a hostname, a glob (`*.example.com`), an IP, any of these with a port
  (`api.example.com:8080`, `10.0.0.1:8080`, `[fd00::1]:8080`), a CIDR, or `*`
  (`interceptAllOutboundHttp`). As in workerd, an address without a port covers port 80 only (443
  for HTTPS), and when several intercepts match, the one registered first wins; `*` takes only what
  no other intercept covers, whenever it was registered.
- **Lifetime**: register before or after `start()`. Registering an address again replaces its
  fetcher; an intercept cannot be removed, and it holds for the container's later starts too.
- **What the fetcher gets**: the guest's request, with its method, headers and body. Its URL names
  where the guest connected: the name it resolved, or the IP it dialled. A guest's `Host` header
  cannot point the URL elsewhere. The response streams back to the guest.
- **Without `enableInternet`**, intercepted HTTP is all that leaves. A name no intercept covers does
  not resolve, and a connection to any other address is refused. This is stricter than workerd,
  whose sidecar still resolves every name. **With `enableInternet`**, what no intercept takes
  follows the engine's `egress`: refused without one, the host's network with `egress: "host"`
  (Node). Intercepts open no new path to the host's network.
- **Across threads**: when the engine runs in a worker (`serveEngine` / `connectEngine`, the
  isolated pool), each fetcher stays where it was registered. Its calls cross a `MessagePort`, and
  response bodies stream back as transferred `ReadableStream`s (`src/outbound/fetcher-port.ts`).

How each engine does it:

- **Wasmer**: the guest's DNS lookups and TCP connects all go to a bridge in JavaScript
  (`src/outbound/wasmer-bridge.ts`, the patched SDK's `network: { mode: "bridge" }`). An
  intercepted name resolves to an address of its own (198.18.0.0/15). A connection to it, or to an
  intercepted IP, is answered by an HTTP/1.1 server in the bridge (`src/outbound/http1.ts`), which
  hands each request to the fetcher. A connection that opens with a TLS ClientHello and that an
  HTTPS intercept covers is terminated in the bridge (`src/outbound/tls/`: TLS 1.3, AES-128-GCM,
  X25519 or P-256, WebCrypto only). Its certificate is issued for the host the guest dialled, by a
  CA the engine creates in memory: its key never leaves the engine's thread. The container trusts
  the CA through a file, `/workspace/.cellb/intercept-ca.crt` (`CELLB_INTERCEPT_CA`,
  `NODE_EXTRA_CA_CERTS`, and `SSL_CERT_FILE` without `enableInternet`), as workerd's containers
  trust the CA it injects. A guest that does not trust it gets no decrypted connection. The guest's own listeners and
  loopback stay inside the sandbox, as before.
- **Lifo**: the worker's guarded `fetch` sends a URL an intercept covers to its fetcher, HTTP or
  HTTPS (Lifo's guests reach the network by URL, so there is no TLS to terminate). The realm cannot
  tell two containers of one engine apart: give each container an engine (a worker) of its own, as
  the isolated pool does. **This is a guard, not a fence**: guest JS that means to can reach the
  realm's real `fetch` (see [Isolation](#isolation)).

`test/outbound-conformance.test.ts` runs one scenario on cellb and on workerd's own containers
(Docker and its egress sidecar). Both must agree on every outcome, except the DNS case above.

## Capabilities

`ctx.container.start({ capabilities })` takes the light container's init shape
(`@statewalker/webrun-light-container`), `{ files, fetch, rpc }`, and maps it onto the container
(statewalker/statewalker-root#424): a guest reaches what it is given and nothing else. Not in
Cloudflare's API: `ctx.container.capabilities` lists what this engine can map (`"capabilities" in
ctx.container` detects the feature).

```js
const mounts = new HostMounts();
installHostFiles(mounts); // or serveHostFiles(port, mounts) for an engine in a worker
const project = await loadProject(dir, { containers: volumeContainerEngine(engine, { mounts }) });

// in the Durable Object
await this.ctx.container.start({
  capabilities: {
    files: [{ path: "/data", files: this.files }, { path: "/lib", files: layer, root: "/pkg", readOnly: true }],
    fetch: env.EGRESS,
    rpc: { notes: env.NOTES },
  },
});
```

- **`files`**: `volumeContainerEngine(engine, { mounts })` registers each FilesApi in `mounts` while
  its container runs (rooted at `root`, read-only where asked) and mounts it at `path`: every file
  operation of the guest is a call to that FilesApi, on the thread that holds `mounts`, through the
  host-filesystem bridge ([FilesApi in containers](#filesapi-in-containers)). Put the wrapper on
  the thread that holds the FilesApis (the cells'): a FilesApi does not cross a port, so
  `connectEngine` and the engines themselves refuse `volumes`.
- **`fetch`**: the intercepts of `*` for HTTP and HTTPS ([Outbound intercepts](#outbound-intercepts)).
  Without it, no network: `enableInternet` is refused with capabilities.
- **`rpc`**: one intercepted hostname, `capabilities.internal`, for HTTP and HTTPS, named in the
  guest's environment as `CAPABILITIES_URL`. `POST /<service>/<method>` with a JSON array of
  arguments calls the service's method: `{ "result": … }`, or `{ "error": { "name", "message" } }`
  with 500. A name not in the map, a field, `Object.prototype`'s names and `then` answer 404;
  other methods 405, a body that is not a JSON array 400. Its intercepts go before the object's
  own; `fetch` is the fallback after them (an intercept the object registers later still takes its
  host, and the object's own `interceptAllOutboundHttp` is kept over it).
- **Per start**: the capabilities hold for the container that `start()` starts, not for its later
  starts (unlike `interceptOutboundHttp`, which holds for them). A `start({ capabilities })` while
  the container runs or starts is refused: it would get a container without them.
- **Not mapped**: a capability the engine does not list fails the start. An isolated pool's
  containers start warm, so they take none.

Tested on Wasmer and Lifo, in Node (`test/capabilities.test.ts`, a Durable Object included) and in
Chromium (`e2e-browser/capabilities.spec.ts`).

## Threads: where each part runs

The Wasmer client's core (package download and compile, the virtual filesystem, the scheduler)
runs on the thread that calls `new Wasmer()`. Each guest thread runs in a Wasmer pool worker.
Sandbox and process objects are bound to the client's thread and cannot be posted elsewhere.

```
 page main thread            cellb node worker              engine worker            Wasmer pool workers
 ─────────────────           ─────────────────              ─────────────            ───────────────────
 UI                          cells (Durable Objects)        new Wasmer()             guest threads
 FilesApi + policy  <──────  ctx.container ──connectEngine──> serveEngine            (python, php, …)
   serveHostFiles     files    = createContainer(proxy)      wasmerContainerEngine    block on Atomics.wait
                      calls                                  installHostFiles(        for each fs call
                                                               forwardHostFiles) <── fs requests (SAB)
```

- Keep `new Wasmer()` off any thread that must stay responsive. Measured with the same Python
  scenario: on the main thread the longest stall was 1,479 ms (Chromium) and 1,530 ms (Node) on the
  first start, 102 to 154 ms later; with the engine in a worker, 13 ms and 27 ms.
- In a browser the engine can live in the node's Dedicated Worker (simplest) or a worker of its own
  (`serveEngine`), and Wasmer's pool workers then start as nested workers.
- In Node, run the engine in a `worker_threads` worker so a container's first start does not stall
  every cell's event loop.

## FilesApi in containers

A container mount (`mounts: [{ path: "/data", id }]`) is served by a FilesApi through Wasmer's
host-filesystem bridge. A guest call travels like this:

1. The guest's WASIX thread, in a pool worker, posts `{ type: "wasmer-filesystem-rpc", mount,
   method, args, response: SharedArrayBuffer }` to the client's thread and blocks on `Atomics.wait`.
2. The client's thread passes it to `globalThis.__wasmerHandleFileSystemRpc`, which
   `installHostFiles(handler)` sets.
3. The handler answers (`HostMounts`) or forwards the message, SharedArrayBuffer included, to a port
   (`forwardHostFiles`) whose other end owns the FilesApi (`serveHostFiles`).
4. Whoever holds the message writes the reply into the SharedArrayBuffer and notifies the guest.

Only the guest's thread blocks, so any thread with a free event loop can serve:

| Who serves | Use when | Wiring |
| --- | --- | --- |
| The Wasmer client's thread | The FilesApi lives there (Node scripts, the engine worker) | `installHostFiles(mounts)` |
| The page's main thread | The FilesApi belongs to the UI (File System Access handles, an editor's state) | engine worker: `installHostFiles(forwardHostFiles(port))`; page: `serveHostFiles(port, mounts)` |
| A worker of its own | Storage with synchronous or slow back ends (OPFS, remote) kept off both | as above, with the worker serving |

### Security model

The FilesApi handed to `HostMounts.add()` is the boundary. Build it with
`@statewalker/webrun-files-composite`:

```js
const view = new CompositeFilesApi(new MemFilesApi())
  .mount("/input", readOnly(new FilteredFilesApi(input, newPathFilter("/.private"))))
  .mount("/output", new GuardedFilesApi(output, [{ operations: ["write"], check: (p) => p.endsWith(".txt") }]));
const id = mounts.add(view);
```

- Hidden paths (`FilteredFilesApi`) do not exist for the guest: `ENOENT`, and they are left out of
  listings.
- A refused mutation (a guard, `readOnly`) is `EACCES`, which Python raises as `PermissionError`. An
  error without a code from a mutating FilesApi call is treated as a refusal (fail closed); from a
  read it is `EIO`.
- The refusal comes at `open()` for writing, not at `close()`: the volume writes the file back once
  at its first open for writing, so guests that never close explicitly still see the error. Cost:
  one rewrite of the file per first open for writing.
- Paths are relative to the mount; `..` that escapes it is `EACCES`, absolute paths `EINVAL`.
- `HostMounts.add(files, { readOnly: true })` refuses every mutation with `EROFS` before the
  FilesApi sees it (a read-only filesystem, not a refused permission). Lifo guests see `EROFS`;
  Wasmer's core, compiled into the SDK, gives the guest `EPERM` for every refusal.
- An unregistered mount id answers `ENOENT`.

Protocol details the volume handles: reads and writes in chunks of at most 64 KiB; files opened for
writing are buffered (FilesApi writes whole files) and written back on `flush`, `close` and `sync`;
times are reported from `lastModified` and `setTimes` is accepted but not stored; no symlinks.

## Isolation

- **Code:** each container is a WASIX sandbox in Wasmer's workers. A guest has no system calls
  outside WASIX and no access to the page's or the process's JavaScript.
- **Network:** `network: { mode: "bridge", peers: [] }`: a virtual localhost per container, and
  two containers cannot reach each other (tested). Nothing leaves but
  [intercepted HTTP](#outbound-intercepts). Other names do not resolve and other connections are
  refused (tested in Node and Chromium). `enableInternet: true` is refused unless the engine was
  created with `egress: "host"`. That gives such a container the host's network, unfenced, for what
  no intercept takes (for trusted build steps; Wasmer: Node only). Lifo guests reach the network
  through their worker's `fetch`: `lifoContainerEngine` guards it (and `WebSocket`,
  `XMLHttpRequest`, `EventSource`) unless a running container was started with
  `enableInternet` (tested in Node and Chromium).
- **Lifo is for trusted code.** Lifo is not a security boundary: guest JS runs in the worker's JavaScript realm and can reach its real globals (`Function('return globalThis')()`), so the egress guard and the mounts constrain cooperative code, not hostile code; in Node such code reaches `process` and from there the host's network and filesystem. Run untrusted code in Wasmer. The isolation above is Wasmer's.
- **Files:** only what the mounts' FilesApi allows (above).
- **Runaway guests:** a guest in a compute loop is not stopped by `kill()` or `destroy()`; only
  terminating its Wasmer client's worker stops it (`recyclableEngine`, above).
- **Failure domain:** a guest that crashes the runtime (`WORKER_FAILED`) stops the Wasmer client's
  whole worker pool, and every later start on that client fails ("Scheduler is dead"). Use one
  client per trust domain (per extension or tenant), and recreate the engine after `WORKER_FAILED`.
- **Not enforced:** CPU and memory limits per container (`instance_type`), disk size.

## CellB in practice

`ctx.container` is part of CellB's runtime (`@statewalker/cellb/container`):

- **The port.** `loadProject(…, { containers: engine })`, `ProjectHost.containers` or
  `createCellRuntime({ containers: { engine, images } })`. The engine can be in-process
  (`wasmerContainerEngine`) or in a worker (`connectEngine(port)`), which keeps Wasmer's core off
  the cells' thread.
- **The manifest.** `containers` keeps celld's keys; CellB's image comes from
  `cellb.containers.<class>` (`packages`, `files`, `entrypoint`, `env`), which celld and wrangler
  do not read. File references (`"./server.py"`) are read when the project is loaded from its
  sources, and `cellb build` writes their content into the built `wrangler.json`. A class without
  an image, or a host without an engine, is reported in `unsupported`, saying which is missing.
- **Lifecycle.** One container per cell, kept by the runtime across the object's instances
  (hibernation, resets), as celld keeps it across idle evictions. A container with no call for its
  inactivity timeout (10 minutes by default) is destroyed; `project.close()` destroys them all. On
  a fleet the container lives with the node's lease on the cell: a node that loses the cell, or
  gives it back, destroys its container, so a cell never has two.
- **Not yet:** named host mounts in the manifest (a FilesApi is mounted from the host's code, see
  the pools), images stored as WEBC with a build (packages come from the registry and its cache),
  `max_instances`.

### On a fleet of CellB nodes

`cellb serve --containers MODULE` gives a fleet node an engine (the module's default export
makes it); this package has two such modules:

```sh
cellb serve ./project --bucket s3://cells/fleet --containers ./serve/lifo.ts     # Lifo, in a worker
cellb serve ./project --bucket s3://cells/fleet --containers ./serve/wasmer.ts   # Wasmer (WASIX)
```

A cell's container runs on the node that owns the cell. When the node dies or leaves, another
node takes the cell, starts the same image (`cellb.containers.<class>` of the project) and runs
the same scripts; the cell's storage goes on from where it was, the container's own files do not
(a new container, as on celld). Lifo runs in a worker of its own (`serve/lifo-worker.ts`): it
guards the network of the realm it runs in, which must not be the node's, whose bucket and peers
are reached with `fetch`. Behind an HTTP proxy, Wasmer reaches its registry from Node with
`NODE_USE_ENV_PROXY=1`.

`test/fleet-migration.test.ts` runs three `cellb serve` nodes on one RustFS bucket, six cells each
running a job script in its container on every call, then crashes (SIGKILL, the node's process
group) and stops (SIGTERM) the node owning the most cells. Every cell answers again on a live node,
its job runs in a new container there, and its run count goes on. Recorded in
`bench/results/fleet-migration.json` (Node 22, one 4-vCPU VM):

| | Lifo (`node job.js`) | Wasmer (`python job.py`) |
| --- | --- | --- |
| A cell's first call: container start / whole call | 26 ms / 171 ms | 2.8 s / 4.0 s |
| A call to a running container: the script / whole call (p50) | 64 ms / 70 ms | 249 ms / 262 ms |
| Its node crashes (SIGKILL): the cells answer again after | 9.0 s | 8.7 s |
| Its node leaves (SIGTERM): the cells answer again after | 0.19 s | 4.9 s (a new Python container starts) |

After a crash the cells wait for the dead node's lease (10 s from its last renewal), then the node
taking them recovers its log tier session first, as celld does. After a graceful leave they move
at once; what remains is the new container's start.

## Measured

| | Node 22 | Chromium |
| --- | --- | --- |
| First Python container, empty cache / cached | 3.4 s / 2.0 s | 5.3 s / 2.2 s |
| Next container, or restart | ~0.4 s | ~0.4 s |
| A request through `getTcpPort().fetch()` | 2–4 ms | 15–30 ms |
| Memory per Python container | 99 MB | 73 MB (renderer) |
| Python containers one node ran, all answering | **132** (stopped by the 2 GB reserve, 16 GB machine) | **123** (then the 124th start failed: the result records a timeout waiting for the guest's port; the console showed `WebAssembly.Memory()` failing) |

[Containers per node](docs/capacity.md) has the method, PHP, threads and the cost of closing a node.

## The @wasmer/sdk patch

`patches/@wasmer__sdk@0.19.1.patch` (pnpm `patchedDependencies`) adds what the SDK's core has but
its public API does not expose; each is a change to ask upstream for:

- `sandbox.ports.fetch(port, request)` and `sandbox.ports.connect(port)` (core `handleHttpRequest`,
  `connectTcp`): `getTcpPort()` without a ServiceWorker or real host ports;
- `mounts` (and `storage`) in `sandboxes.create()` (core `mountHost`, `storageHost`);
- the host-filesystem bridge in Node pool workers, as browser workers have it;
- `network: { mode: "bridge", bridge, peers, upstream }`: the guest's DNS and TCP go to a caller's
  bridge (the core's WISP path, `networkWisp`), in Node and in browsers, found by its id before the
  SDK's own; `upstream: "host"` (Node) hands it a host network bridge for what it lets through
  ([Outbound intercepts](#outbound-intercepts)).

`scripts/patch-wasmer-sdk.mjs` regenerates it.

## Tests

```bash
pnpm --filter @statewalker/cellb-containers test
pnpm --filter @statewalker/cellb-containers e2e
pnpm --filter @statewalker/cellb-containers test:images
pnpm --filter @statewalker/cellb-containers test:oci
pnpm --filter @statewalker/cellb-containers test:capabilities
```

`test:images` runs the app-image tests alone (Wasmer and Lifo, an image served from another Node
process); CI runs them on every pull request (`containers-images` in `.github/workflows/ci.yml`).

`test:oci` runs the OCI export tests; the skopeo, Docker and registry checks need those tools (and
`OCI_REGISTRY`, a registry's URL) and are skipped without them, unless `OCI_TOOLS_REQUIRED=1`
(CI's `containers-oci` job), where a missing tool fails the run.

`test/outbound-*.test.ts` and `e2e-browser/outbound.spec.ts` test the outbound intercepts; CI runs
them on every pull request (`containers-outbound`). That job also runs the conformance test live on
workerd (`OUTBOUND_CONFORMANCE_WORKERD=1`: Docker required). Without Docker, cellb is compared with
workerd's recorded outcomes (`test/fixtures/outbound-conformance/workerd.json`). `RECORD=1`
rewrites the record from a live run.

`test` runs in Node (the Node example is skipped without JSPI, that is before Node 24). `e2e` runs
Chromium through Playwright; `PW_CHROMIUM` picks the binary. The first run downloads the WASIX
packages into `.wasmer/`.

Capacity runs are opt-in (Linux; minutes to an hour each):

```bash
CONTAINERS_CAPACITY=1 CAPACITY_EXAMPLES=python pnpm vitest run test/capacity.test.ts
CONTAINERS_CAPACITY=1 CAPACITY_MAX=200 CAPACITY_EXAMPLES=python pnpm e2e capacity
```

Not covered yet: Firefox and Safari; egress for Wasmer containers in browsers beyond the
intercepts (none exists);
recovery after `WORKER_FAILED`. Not implemented: `storage` (a FilesApi as `/workspace`), which the
patched SDK supports.
