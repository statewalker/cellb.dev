import { forwardHostFiles, installHostFiles } from "./files/bridge.ts";
import { InterceptTable, parseAddr } from "./outbound/rules.ts";
import { createInterceptCa, type InterceptCa } from "./outbound/tls/ca.ts";
import { InterceptBridge } from "./outbound/wasmer-bridge.ts";
import type { PortLike } from "./rpc.ts";
import { volumesRefused } from "./volumes.ts";
// The ContainerEngine port and its Wasmer implementation.

// The engine port and its types are cellb's (@statewalker/cellb/container): one definition of
// the API that ctx.container, the pools and every engine share.
import type {
  ContainerEngine,
  ContainerHandle,
  ContainerSpec,
  OutboundIntercept,
  SpawnedProcess,
  TcpSocket,
} from "@statewalker/cellb/container";

export type {
  ContainerCapabilities,
  ContainerEngine,
  ContainerHandle,
  ContainerSpec,
  ExecOptions,
  ExecResult,
  FilesMount,
  OutboundFetcher,
  OutboundIntercept,
  SpawnedProcess,
  TcpSocket,
} from "@statewalker/cellb/container";

export interface WasmerEngineOptions {
  /**
   * Lets containers ask for `enableInternet: true`. "host" (Node only) gives them the host's
   * network with NO fence (the node, private ranges, the Internet): for trusted build steps such
   * as installing dependencies, never for code you did not write. Default: no egress.
   */
  egress?: "host";
  log?: (event: string, data?: Record<string, unknown>) => void;
}

// The subset of @wasmer/sdk this engine uses (the Node and browser clients share it). The SDK is
// patched (patches/@wasmer__sdk@0.19.1.patch): ports.fetch/connect and `mounts`.
interface WasmerProcess {
  stdin: { toWritableStream(): WritableStream<Uint8Array> } | null;
  stdout: { toReadableStream(): ReadableStream<Uint8Array>; lines(): AsyncIterable<string> } | null;
  stderr: { toReadableStream(): ReadableStream<Uint8Array>; lines(): AsyncIterable<string> } | null;
  wait(o?: { check?: boolean }): Promise<{ exitCode: number; reason: string }>;
  terminate(o?: { gracePeriodMs?: number }): Promise<void>;
  kill(): Promise<void>;
}
interface WasmerSandbox {
  command(
    cmd: string,
    args?: readonly string[],
    options?: { env?: Record<string, string>; cwd?: string },
  ): {
    run(o?: {
      check?: boolean;
    }): Promise<{ exitCode: number; stdout: { text(): string }; stderr: { text(): string } }>;
    spawn(o?: Record<string, unknown>): Promise<WasmerProcess>;
  };
  ports: {
    wait(port: number, o?: { timeoutMs?: number }): Promise<void>;
    fetch(port: number, request: Request): Promise<Response>;
    connect(port: number): TcpSocket;
  };
  close(): Promise<void>;
}
export interface WasmerLike {
  packages: { load(source: string | Uint8Array): Promise<unknown> };
  sandboxes: { create(options: Record<string, unknown>): Promise<unknown> };
}

/** A ContainerEngine on a `Wasmer` client from @wasmer/sdk/node or @wasmer/sdk/browser. */
export function wasmerContainerEngine(
  wasmer: WasmerLike,
  opts: WasmerEngineOptions = {},
): ContainerEngine {
  const log = opts.log ?? (() => {});
  // Package source -> Promise<Package>: cells share one download and compile.
  const packages = new Map<string | Uint8Array, Promise<unknown>>();
  const load = (source: string | Uint8Array) => {
    let p = packages.get(source);
    if (!p) {
      p = wasmer.packages.load(source);
      packages.set(source, p);
      p.catch(() => packages.delete(source));
    }
    return p;
  };
  const handles = new Set<ContainerHandle>();
  let live = 0;
  // the engine's CA for HTTPS intercepts: created at the first start, its key kept in this realm
  let caPromise: Promise<InterceptCa> | undefined;
  const ca = () => {
    caPromise ??= createInterceptCa();
    caPromise.catch(() => {
      caPromise = undefined;
    });
    return caPromise;
  };

  const spawnOf =
    (sandbox: WasmerSandbox) =>
    async (argv: string[]): Promise<SpawnedProcess> => {
      const [cmd, ...args] = argv;
      const p = await sandbox
        .command(cmd, args)
        .spawn({ stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      return {
        stdin: p.stdin!.toWritableStream(),
        stdout: p.stdout!.toReadableStream(),
        stderr: p.stderr!.toReadableStream(),
        wait: () =>
          p.wait({ check: false }).then((o) => ({ exitCode: o.exitCode, reason: o.reason })),
        kill: () => p.kill(),
      };
    };

  return {
    get running() {
      return live;
    },
    async checkIntercept(rule) {
      checkIntercept(rule as OutboundIntercept);
    },
    async close() {
      await Promise.all([...handles].map((h) => h.destroy().catch(() => {})));
    },
    async start(spec) {
      if (spec.image !== undefined) throw imageRefused();
      if (spec.volumes?.length) throw volumesRefused();
      if (spec.enableInternet && opts.egress !== "host")
        throw new Error(
          'enableInternet: true needs an egress policy: wasmerContainerEngine(wasmer, { egress: "host" }) for trusted build steps',
        );
      const intercepts = new InterceptTable();
      for (const rule of spec.intercepts ?? []) intercepts.set(rule);
      // HTTPS intercepts terminate TLS with certificates from the engine's CA, which every
      // container trusts through a file (whether it has HTTPS intercepts now or gets them later)
      const authority = await ca();
      const t0 = performance.now();
      const pkgs = await Promise.all(spec.packages.map(load));
      // Every DNS lookup and TCP connect of the guest goes to this bridge (outbound/wasmer-bridge.ts):
      // intercepted HTTP to its fetcher; the rest refused (no egress), or with egress (a trusted
      // build step, Node: enableInternet and egress "host") to the host's network, unfenced. A
      // virtual localhost of its own: two containers cannot reach each other.
      const bridge = new InterceptBridge({ intercepts, log, ca });
      const sandbox = (await wasmer.sandboxes.create({
        packages: pkgs,
        files: { ...spec.files, [INTERCEPT_CA_PATH.slice("/workspace/".length)]: authority.pem },
        env: caEnv(spec),
        mounts: spec.mounts,
        network: {
          mode: "bridge",
          bridge,
          peers: [],
          ...(spec.enableInternet && { upstream: "host" }),
        },
      })) as WasmerSandbox;
      live++;
      let running = true;
      let main: WasmerProcess | undefined;
      let stopIdle: (() => void) | undefined;
      let exited: Promise<{ exitCode: number; reason: string }>;
      const output = { stdout: "", stderr: "" };
      if (spec.entrypoint?.length) {
        const [cmd, ...args] = spec.entrypoint;
        main = await sandbox
          .command(cmd, args, spec.workdir ? { cwd: spec.workdir } : {})
          .spawn({ stdout: "pipe", stderr: "pipe" });
        for (const key of ["stdout", "stderr"] as const) {
          void (async () => {
            try {
              for await (const line of main![key]!.lines())
                output[key] = `${output[key]}${line}\n`.slice(-8192);
            } catch {}
          })();
        }
        exited = main
          .wait({ check: false })
          .then((o) => ({ exitCode: o.exitCode, reason: o.reason }));
      } else {
        // An exec-only container (a sandbox) runs until destroyed.
        exited = new Promise((resolve) => {
          stopIdle = () => resolve({ exitCode: 137, reason: "terminated" });
        });
      }
      const done = exited.then((r) => {
        running = false;
        live--;
        handles.delete(handle);
        void sandbox.close().catch(() => {});
        return r;
      });
      log("container_started", { label: spec.label, startMs: Math.round(performance.now() - t0) });
      const handle: ContainerHandle & { output: typeof output } = {
        get running() {
          return running;
        },
        output,
        monitor: () => done,
        waitForPort: (port, timeoutMs = 30_000) => sandbox.ports.wait(port, { timeoutMs }),
        fetch: (port, request) => sandbox.ports.fetch(port, request),
        connect: (port) => sandbox.ports.connect(port),
        async exec(argv, options = {}) {
          const [cmd, ...args] = argv;
          const out = await sandbox
            // an explicit `cwd: undefined` (pools pass run.cwd as is) keeps the image's workdir
            .command(cmd, args, { env: options.env, cwd: options.cwd ?? spec.workdir })
            .run({ check: false });
          return { exitCode: out.exitCode, stdout: out.stdout.text(), stderr: out.stderr.text() };
        },
        spawn: spawnOf(sandbox),
        async intercept(rule) {
          intercepts.set(rule);
        },
        async signal(signo) {
          if (!main) return void stopIdle?.();
          if (signo === 9) await main.kill();
          else await main.terminate({ gracePeriodMs: 2000 });
        },
        async destroy() {
          if (!running) return;
          if (main) await main.kill().catch(() => {});
          else stopIdle?.();
          await done;
        },
      };
      handles.add(handle);
      return handle;
    },
  };
}

/**
 * A Wasmer engine for a container worker: the guests' filesystem calls are forwarded to `files`,
 * where the pool serves the mounted FilesApis (serveHostFiles).
 */
export function wasmerWorkerEngine(wasmer: WasmerLike, files: PortLike): ContainerEngine {
  installHostFiles(forwardHostFiles(files));
  return wasmerContainerEngine(wasmer);
}

/** An intercept this engine can honour: any well-formed address, HTTP or HTTPS. */
function checkIntercept(rule: OutboundIntercept): OutboundIntercept {
  parseAddr(rule.addr); // a TypeError for a malformed address
  return rule;
}

/** Where a Wasmer container finds the CA of its HTTPS intercepts (sandbox files live in /workspace). */
export const INTERCEPT_CA_PATH = "/workspace/.cellb/intercept-ca.crt";

/**
 * The container's environment, with the intercept CA: `CELLB_INTERCEPT_CA` names its file, and
 * `NODE_EXTRA_CA_CERTS` adds it for Node-compatible runtimes. Without egress the CA is the only
 * one a container needs, so `SSL_CERT_FILE` (OpenSSL: Python, curl) points at it too, unless the
 * spec sets it; with egress the container keeps its own bundle and trusts the CA only if told to.
 */
function caEnv(spec: ContainerSpec): Record<string, string> {
  const env: Record<string, string> = {
    CELLB_INTERCEPT_CA: INTERCEPT_CA_PATH,
    NODE_EXTRA_CA_CERTS: INTERCEPT_CA_PATH,
  };
  if (!spec.enableInternet) env.SSL_CERT_FILE = INTERCEPT_CA_PATH;
  return { ...env, ...spec.env };
}

/** What an engine that does not open images answers a spec with an `image`. */
export function imageRefused(): Error {
  return new Error(
    "this engine cannot start an image: wrap it with imageContainerEngine(engine, { images, mounts })",
  );
}
