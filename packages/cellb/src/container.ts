// ctx.container: Cloudflare's container API (as celld implements it) over a container engine.
// The engine is a port: @statewalker/cellb-containers provides Wasmer and Lifo engines.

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
}
export interface Container {
  readonly running: boolean;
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
  return {
    get running() {
      return !!handle?.running;
    },
    start(options = {}) {
      if (handle?.running) {
        touch();
        return Promise.resolve();
      }
      const refused = opts.refuse?.();
      if (refused) return Promise.reject(new Error(`the container cannot start: ${refused}`));
      const gen = generation;
      // Egress is the engine's decision: one without an egress policy refuses enableInternet.
      starting ??= engine
        .start({
          ...image,
          entrypoint: options.entrypoint ?? image.entrypoint,
          env: { ...image.env, ...options.env },
          enableInternet: options.enableInternet ?? false,
          label: opts.label ?? image.label,
          ...(intercepts.size > 0 && { intercepts: [...intercepts.values()] }),
        })
        .then(async (h) => {
          if (gen !== generation) {
            // destroyed (or closed) while starting: what started does not outlive that
            await h.destroy().catch(() => {});
            throw new Error("the container was destroyed while it started");
          }
          if (intercepts.size > 0 && !h.intercept) {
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
        // a Request as is: an upgrade request keeps its headers as an own property
        // (browsers drop Upgrade and Sec-* from a copy). Activity until the response arrives
        // (a WebSocket after its 101 is the caller's to keep alive with calls).
        fetch: (input, init) =>
          during((h) =>
            h.fetch(port, input instanceof Request && !init ? input : new Request(input, init)),
          ),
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
