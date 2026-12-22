// ctx.container: Cloudflare's container API (as celld implements it) over a container engine.
// The engine is a port: @statewalker/cellb-containers provides Wasmer and Lifo engines.
import type { FilesApi } from "@statewalker/webrun-files";
import { fetchThrough, type RedirectPolicy } from "./ws/workers-fetch.js";

/** Cloudflare's Fetcher, as far as an outbound intercept uses it. */
export interface OutboundFetcher {
  fetch(request: Request): Promise<Response>;
}
/**
 * An outbound intercept: the container's HTTP (or HTTPS) to `addr` goes to `fetcher`. `addr` is a
 * hostname, a glob ("*.example.com"), an IP, an IP and a port, a CIDR, or "*" (everything).
 */
export interface OutboundIntercept {
  kind: "http" | "https";
  addr: string;
  fetcher: OutboundFetcher;
}

/**
 * A FilesApi mounted into a container: the `files` capability's entries, the light container's
 * `Mount` (@statewalker/webrun-light-container), as the engine gets them.
 */
export interface FilesMount {
  /** Where the guest sees it (absolute). */
  path: string;
  /** The capability: every operation the guest makes on the mount is a call to it. */
  files: FilesApi;
  /** The folder of `files` mounted (default `/`). */
  root?: string;
  /** A layer: readable, every change refused (`EROFS`). */
  readOnly?: boolean;
}

/**
 * What a container's guest may reach, and nothing else: the light container's `capabilities`
 * (statewalker/statewalker-root#424). Not Cloudflare's API: feature-detect it with
 * `container.capabilities`.
 */
export interface ContainerCapabilities {
  /** FilesApi mounts: the engine mounts each one, and the guest's file operations reach it. */
  files?: FilesMount[];
  /** The guest's outbound HTTP and HTTPS, every host (a Fetcher). Absent: no network. */
  fetch?: OutboundFetcher;
  /**
   * Services the guest calls by name at {@link CAPABILITIES_HOST}: `POST /<name>/<method>` with a
   * JSON array of arguments answers `{ result }` (or `{ error: { name, message } }`). Each value is
   * an object whose methods are called (a Workers RPC stub, a plain object).
   */
  rpc?: Record<string, object>;
}

/** What `capabilities` can carry, as `Container.capabilities` lists them. */
export type CapabilityName = keyof ContainerCapabilities;

/**
 * The hostname a container's guest reaches its `rpc` capabilities at, over HTTP or HTTPS. The
 * container's environment names it too: `CAPABILITIES_URL` (`http://capabilities.internal`).
 */
export const CAPABILITIES_HOST = "capabilities.internal";

export interface ContainerSpec {
  /**
   * An app image to start from: the commit id of an image (ADR app-images-as-git-layers). An
   * engine that knows images (`imageContainerEngine` in @statewalker/cellb-containers) mounts its
   * files read-only at its `mountPath` and fills the rest of the spec from its config; the others
   * refuse it.
   */
  image?: string;
  packages: (string | Uint8Array)[];
  files?: Record<string, string | Uint8Array>;
  entrypoint?: string[];
  /** The working directory of the entrypoint and the default one of exec() (Docker's WORKDIR). */
  workdir?: string;
  env?: Record<string, string>;
  enableInternet?: boolean;
  mounts?: { path: string; id: number; readOnly?: boolean }[];
  /**
   * FilesApi mounts (the `files` capability). An engine that mounts them says so
   * (`ContainerEngine.volumes`: `volumeContainerEngine` in @statewalker/cellb-containers); the
   * others refuse a spec with any.
   */
  volumes?: FilesMount[];
  /**
   * The intercepts in force when the container starts. An engine that cannot intercept refuses a
   * spec with any; one that can gives its handle `intercept()` for those registered later.
   */
  intercepts?: OutboundIntercept[];
  label?: string;
}
export interface ExecOptions {
  env?: Record<string, string>;
  cwd?: string;
}
export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}
export interface SpawnedProcess {
  stdin: WritableStream<Uint8Array>;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  wait(): Promise<{ exitCode: number; reason: string }>;
  kill(): Promise<void>;
}
export interface TcpSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): void;
}
export interface ContainerHandle {
  readonly running: boolean;
  monitor(): Promise<{ exitCode: number; reason: string }>;
  waitForPort(port: number, timeoutMs?: number): Promise<void>;
  fetch(port: number, request: Request): Promise<Response>;
  connect(port: number): TcpSocket;
  exec(argv: string[], options?: ExecOptions): Promise<ExecResult>;
  spawn?(argv: string[]): Promise<SpawnedProcess>;
  signal(signo: number): Promise<void>;
  destroy(): Promise<void>;
  /**
   * Adds an outbound intercept to the running container, or replaces the one with the same kind
   * and address. Absent on an engine that cannot intercept.
   */
  intercept?(rule: OutboundIntercept): Promise<void>;
}
export interface ContainerEngine {
  readonly running: number;
  /** The engine mounts `ContainerSpec.volumes` (FilesApi mounts): the `files` capability. */
  readonly volumes?: boolean;
  /**
   * Refuses an intercept this engine could not honour (a malformed address, HTTPS it cannot
   * terminate) when it is registered, so a container never holds one that fails every start.
   */
  checkIntercept?(rule: Pick<OutboundIntercept, "kind" | "addr">): Promise<void>;
  start(spec: ContainerSpec): Promise<ContainerHandle>;
  close(): Promise<void>;
}
export interface StartOptions {
  entrypoint?: string[];
  env?: Record<string, string>;
  enableInternet?: boolean;
  /**
   * What the guest may reach (cellb, not Cloudflare): files, fetch and rpc, as the light
   * container takes them. They hold for the container this start starts; a start with them while
   * the container runs or starts is refused. With capabilities the network is the `fetch`
   * capability (the fallback after the object's own intercepts): `enableInternet` is refused.
   */
  capabilities?: ContainerCapabilities;
}
export interface Container {
  readonly running: boolean;
  /**
   * The capabilities `start({ capabilities })` can map on this container's engine (cellb only:
   * absent on Cloudflare, so `"capabilities" in ctx.container` detects the feature). `files`
   * needs an engine that mounts FilesApis, `fetch` and `rpc` one that intercepts.
   */
  readonly capabilities: readonly CapabilityName[];
  start(options?: StartOptions): Promise<void>;
  monitor(): Promise<{ exitCode: number; reason: string }>;
  destroy(): Promise<void>;
  signal(signo: number): Promise<void>;
  exec(argv: string[], options?: ExecOptions): Promise<ExecResult>;
  spawn(argv: string[]): Promise<SpawnedProcess>;
  waitForPort(port: number, timeoutMs?: number): Promise<void>;
  setInactivityTimeout(ms: number): void;
  getTcpPort(port: number): {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
    connect(): TcpSocket;
  };
  /**
   * The container's HTTP to `addr` goes to `fetcher` (Cloudflare's interceptOutboundHttp): a
   * hostname, a glob, an IP, an IP and a port, or a CIDR. With `enableInternet: false`, only
   * intercepted traffic leaves the container. Registering `addr` again replaces its fetcher; an
   * intercept cannot be removed. It holds from now on, and for the container's later starts.
   */
  interceptOutboundHttp(addr: string, fetcher: OutboundFetcher): Promise<void>;
  /** All of the container's HTTP goes to `fetcher`, unless a more specific intercept takes it. */
  interceptAllOutboundHttp(fetcher: OutboundFetcher): Promise<void>;
  /**
   * The container's HTTPS to `addr` (a hostname, a glob or "*") goes to `fetcher`, TLS terminated
   * by the engine (an engine that cannot terminate TLS refuses it).
   */
  interceptOutboundHttps(addr: string, fetcher: OutboundFetcher): Promise<void>;
}

/** A service or method name of the rpc capability: a plain identifier. */
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** The capabilities `engine` can map (Container.capabilities). */
function capabilitiesOf(engine: ContainerEngine): CapabilityName[] {
  const out: CapabilityName[] = [];
  if (engine.volumes === true) out.push("files");
  // an engine that checks intercepts is one that takes them
  if (typeof engine.checkIntercept === "function") out.push("fetch", "rpc");
  return out;
}

const isFilesApi = (files: unknown): files is FilesApi =>
  typeof (files as FilesApi | undefined)?.read === "function" &&
  typeof (files as FilesApi).stats === "function" &&
  typeof (files as FilesApi).list === "function";

/**
 * A start's capabilities as parts of its spec: the volumes, the intercepts that go before the
 * object's own (rpc's hostname) and after them (fetch's catch-all), and the environment.
 */
function mapCapabilities(
  caps: ContainerCapabilities,
  supported: readonly CapabilityName[],
): {
  volumes: FilesMount[];
  first: OutboundIntercept[];
  last: OutboundIntercept[];
  env: Record<string, string>;
} {
  if (caps === null || typeof caps !== "object")
    throw new TypeError("capabilities: an object of files, fetch and rpc");
  for (const [name, value] of Object.entries(caps)) {
    if (value === undefined) continue;
    if (name !== "files" && name !== "fetch" && name !== "rpc")
      throw new TypeError(`capabilities: unknown capability ${JSON.stringify(name)}`);
    if (!supported.includes(name))
      throw new Error(
        `capabilities: this container engine cannot map the ${name} capability (it maps: ${supported.join(", ") || "none"})`,
      );
  }
  const volumes: FilesMount[] = [];
  for (const mount of caps.files ?? []) {
    if (typeof mount?.path !== "string" || !mount.path.startsWith("/"))
      throw new TypeError("capabilities.files: each mount needs an absolute path");
    if (!isFilesApi(mount.files))
      throw new TypeError(`capabilities.files: the mount at ${mount.path} needs a FilesApi`);
    if (mount.root !== undefined && typeof mount.root !== "string")
      throw new TypeError(`capabilities.files: the root of ${mount.path} is a path`);
    volumes.push({
      path: mount.path,
      files: mount.files,
      ...(mount.root !== undefined && { root: mount.root }),
      ...(mount.readOnly && { readOnly: true }),
    });
  }
  const first: OutboundIntercept[] = [];
  const last: OutboundIntercept[] = [];
  const env: Record<string, string> = {};
  if (caps.rpc !== undefined) {
    if (caps.rpc === null || typeof caps.rpc !== "object")
      throw new TypeError("capabilities.rpc: an object of services by name");
    const services = new Map<string, object>();
    for (const [name, service] of Object.entries(caps.rpc)) {
      if (!IDENTIFIER.test(name))
        throw new TypeError(`capabilities.rpc: ${JSON.stringify(name)} is not a plain identifier`);
      if (service === null || (typeof service !== "object" && typeof service !== "function"))
        throw new TypeError(`capabilities.rpc: ${name} is not an object`);
      services.set(name, service);
    }
    const fetcher = rpcFetcher(services);
    first.push(
      { kind: "http", addr: CAPABILITIES_HOST, fetcher },
      { kind: "https", addr: CAPABILITIES_HOST, fetcher },
    );
    env.CAPABILITIES_URL = `http://${CAPABILITIES_HOST}`;
  }
  if (caps.fetch !== undefined) {
    if (typeof caps.fetch?.fetch !== "function")
      throw new TypeError("capabilities.fetch: a Fetcher (an object with fetch())");
    last.push(
      { kind: "http", addr: "*", fetcher: caps.fetch },
      { kind: "https", addr: "*", fetcher: caps.fetch },
    );
  }
  return { volumes, first, last, env };
}

const answer = (status: number, body: unknown) => Response.json(body, { status });
const refusal = (status: number, name: string, message: string) =>
  answer(status, { error: { name, message } });

/**
 * The rpc capability's hostname: `POST /<service>/<method>`, a JSON array of arguments in the
 * body, calls `service[method](...args)`. Only the services' methods are reachable: a name the
 * map does not hold, a field, and Object.prototype's names (`constructor`, `toString`,
 * `__proto__`, …) and `then` are not found.
 */
function rpcFetcher(services: Map<string, object>): OutboundFetcher {
  return {
    async fetch(request) {
      const parts = new URL(request.url).pathname.split("/").slice(1);
      const [name = "", method = ""] = parts;
      const service = parts.length === 2 ? services.get(name) : undefined;
      const fn =
        service && IDENTIFIER.test(method) && !(method in Object.prototype) && method !== "then"
          ? (service as Record<string, unknown>)[method]
          : undefined;
      if (typeof fn !== "function")
        return refusal(404, "NotFound", `no method ${name}.${method}: POST /<service>/<method>`);
      if (request.method !== "POST")
        return refusal(405, "MethodNotAllowed", "call a method with POST");
      let args: unknown;
      try {
        const text = await request.text();
        args = text.trim() === "" ? [] : JSON.parse(text);
      } catch {
        return refusal(400, "BadRequest", "the body is not JSON");
      }
      if (!Array.isArray(args))
        return refusal(400, "BadRequest", "the body is a JSON array of the arguments");
      try {
        const result = await (fn as (...a: unknown[]) => unknown).apply(service, args);
        return answer(200, { result: result ?? null });
      } catch (e) {
        const err = e as { name?: unknown; message?: unknown } | undefined;
        return refusal(
          500,
          typeof err?.name === "string" ? err.name : "Error",
          typeof err?.message === "string" ? err.message : String(e),
        );
      }
    },
  };
}

/** Cloudflare's default: a container with no request for this long goes to sleep. */
export const DEFAULT_INACTIVITY_MS = 10 * 60_000;

/**
 * A Durable Object's container: Cloudflare's `ctx.container` over an engine. `start()` starts the
 * image (options merged over it) once. A container with no activity for its inactivity timeout is
 * destroyed (the next `start()` starts a fresh one): every call is activity, and so is a call
 * still running (an exec, a request through a port, an open socket), so the timer only counts
 * while none is.
 */
export function createContainer(
  engine: ContainerEngine,
  image: ContainerSpec,
  opts: {
    label?: string;
    /** Why a start is refused now (a runtime that is closing), or undefined to allow it. */
    refuse?: () => string | undefined;
    /** The compatibility flags a port's `fetch()` follows redirects under (a Fetcher's). */
    redirects?: RedirectPolicy;
  } = {},
): Container {
  let handle: ContainerHandle | undefined;
  // the intercepts, by kind and address: they outlive a container, for its next start
  const intercepts = new Map<string, OutboundIntercept>();
  let starting: Promise<void> | undefined;
  // bumped by destroy(): a start that finishes after it destroys what it started
  let generation = 0;
  let busy = 0;
  let idleMs = DEFAULT_INACTIVITY_MS;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const destroy = async () => {
    generation++;
    clearTimeout(idleTimer);
    const h = handle;
    handle = undefined;
    starting = undefined;
    await h?.destroy();
  };
  const touch = () => {
    clearTimeout(idleTimer);
    if (!handle?.running || busy > 0) return;
    idleTimer = setTimeout(() => void destroy().catch(() => {}), idleMs);
    (idleTimer as { unref?: () => void }).unref?.(); // never keeps a Node process alive
  };
  const need = async () => {
    if (!handle?.running) throw new Error("the container is not running: call start() first");
    touch();
    return handle;
  };
  /** Runs `fn` as activity: the inactivity timer waits until it ends. */
  const during = async <T>(fn: (h: ContainerHandle) => Promise<T>): Promise<T> => {
    const h = await need();
    busy++;
    clearTimeout(idleTimer);
    try {
      return await fn(h);
    } finally {
      busy--;
      touch();
    }
  };
  const addIntercept = async (rule: OutboundIntercept) => {
    if (typeof rule.addr !== "string" || !rule.addr.trim())
      throw new TypeError("an intercept needs an address");
    if (typeof rule.fetcher?.fetch !== "function")
      throw new TypeError("an intercept needs a Fetcher (an object with fetch())");
    await engine.checkIntercept?.({ kind: rule.kind, addr: rule.addr });
    const key = `${rule.kind} ${rule.addr.trim().toLowerCase()}`;
    // a starting container: its start carries what was registered before it began
    if (starting) await starting.catch(() => {});
    const h = handle;
    if (h?.running) {
      if (!h.intercept) throw new Error("this container engine cannot intercept outbound traffic");
      await h.intercept(rule);
    }
    intercepts.set(key, rule);
  };
  const supported = Object.freeze(capabilitiesOf(engine));
  return {
    get running() {
      return !!handle?.running;
    },
    capabilities: supported,
    start(options = {}) {
      if (handle?.running) {
        // a running container keeps what it was started with: capabilities cannot be added
        if (options.capabilities !== undefined)
          return Promise.reject(
            new Error(
              "the container is already running: capabilities go to the start() that starts it",
            ),
          );
        touch();
        return Promise.resolve();
      }
      const refused = opts.refuse?.();
      if (refused) return Promise.reject(new Error(`the container cannot start: ${refused}`));
      // The capabilities hold for this start's container only: what the guest may reach. A start
      // that joins one already starting would get that container, without them.
      if (starting && options.capabilities !== undefined)
        return Promise.reject(
          new Error(
            "the container is already starting: capabilities go to the start() that starts it",
          ),
        );
      if (starting) return starting;
      let caps: ReturnType<typeof mapCapabilities> | undefined;
      if (options.capabilities !== undefined) {
        if (options.enableInternet)
          return Promise.reject(
            new Error(
              "enableInternet and capabilities do not go together: the network is the fetch capability",
            ),
          );
        try {
          caps = mapCapabilities(options.capabilities, supported);
        } catch (e) {
          return Promise.reject(e);
        }
      }
      // rpc's hostname before the object's own intercepts (the first match wins), fetch after
      // them; the object's own catch-all of a kind is kept over fetch's (one rule per address)
      const own = new Set([...intercepts.values()].map((r) => `${r.kind} ${r.addr.trim()}`));
      const rules = [
        ...(caps?.first ?? []),
        ...intercepts.values(),
        ...(caps?.last ?? []).filter((r) => !own.has(`${r.kind} ${r.addr}`)),
      ];
      const volumes = caps?.volumes ?? [];
      const gen = generation;
      // Egress is the engine's decision: one without an egress policy refuses enableInternet.
      starting = engine
        .start({
          ...image,
          entrypoint: options.entrypoint ?? image.entrypoint,
          env: { ...image.env, ...options.env, ...caps?.env },
          enableInternet: options.enableInternet ?? false,
          label: opts.label ?? image.label,
          ...(rules.length > 0 && { intercepts: rules }),
          ...(volumes.length > 0 && { volumes }),
        })
        .then(async (h) => {
          if (gen !== generation) {
            // destroyed (or closed) while starting: what started does not outlive that
            await h.destroy().catch(() => {});
            throw new Error("the container was destroyed while it started");
          }
          if (rules.length > 0 && !h.intercept) {
            // an engine that ignored the intercepts would let their traffic past them
            await h.destroy().catch(() => {});
            throw new Error("this container engine cannot intercept outbound traffic");
          }
          handle = h;
          starting = undefined;
          touch();
        })
        .catch((e) => {
          if (gen === generation) starting = undefined;
          throw e;
        });
      return starting;
    },
    monitor: async () => (await need()).monitor(),
    destroy,
    signal: async (signo) => (await need()).signal(signo),
    exec: (argv, options) => during((h) => h.exec(argv, options)),
    async spawn(argv) {
      const h = await need();
      if (!h.spawn) throw new Error("this engine cannot spawn interactive processes");
      // activity until the process exits
      busy++;
      clearTimeout(idleTimer);
      try {
        const p = await h.spawn(argv);
        void p
          .wait()
          .catch(() => {})
          .finally(() => {
            busy--;
            touch();
          });
        return p;
      } catch (e) {
        busy--;
        touch();
        throw e;
      }
    },
    waitForPort: async (port, timeoutMs) => (await need()).waitForPort(port, timeoutMs),
    interceptOutboundHttp: (addr, fetcher) => addIntercept({ kind: "http", addr, fetcher }),
    interceptAllOutboundHttp: (fetcher) => addIntercept({ kind: "http", addr: "*", fetcher }),
    interceptOutboundHttps: (addr, fetcher) => addIntercept({ kind: "https", addr, fetcher }),
    setInactivityTimeout(ms) {
      idleMs = ms;
      touch();
    },
    getTcpPort(port) {
      return {
        // workerd's Fetcher (a ServiceStub): it follows the redirects the container answers, as
        // the other Fetchers do (fetchThrough; its copies carry an upgrade request's headers).
        // Activity until each response arrives (a WebSocket after its 101 is the caller's to
        // keep alive with calls).
        fetch: (input, init) =>
          fetchThrough(input, init, (req) => during((h) => h.fetch(port, req)), opts.redirects),
        connect: () => {
          if (!handle?.running) throw new Error("the container is not running: call start() first");
          const socket = handle.connect(port);
          // activity while the socket is open
          busy++;
          clearTimeout(idleTimer);
          let open = true;
          return {
            readable: socket.readable,
            writable: socket.writable,
            close() {
              if (open) {
                open = false;
                busy--;
                touch();
              }
              socket.close();
            },
          };
        },
      };
    },
  };
}
