// A tab of a project shared by every tab of the origin: it takes its share of the shards
// (joinProjectShards) and sends requests through the ServiceWorker's router.
import {
  type FragmentTabs,
  joinFragmentShards,
  joinProjectShards,
  type ProjectTabs,
  serviceWorkerConnector,
} from "../../../src/browser.js";
import { createWebSocketClass, type WranglerConfig } from "../../../src/index.js";
import { ROUTER, routerConfig } from "../../../test/fragment-router-config.js";

async function serviceWorker(): Promise<ServiceWorker> {
  // The page's query, when it carries router options (sw.ts), goes to the ServiceWorker's URL.
  const options = new URLSearchParams(location.search);
  const swUrl = new URL("./sw.ts", import.meta.url);
  for (const key of ["strip", "root", "host", "wait"])
    if (options.has(key)) swUrl.searchParams.set(key, options.get(key) ?? "");
  // Vite takes a URL ending in ".html", query included (`host=/tabs/host.html`), for a page.
  if (swUrl.search) swUrl.searchParams.set("sw", "1");
  await navigator.serviceWorker.register(swUrl, {
    type: "module",
    scope: "./",
  });
  const reg = await navigator.serviceWorker.ready;
  // Requests must go through it: wait until it controls this page (clients.claim()).
  if (!navigator.serviceWorker.controller)
    await new Promise((r) =>
      navigator.serviceWorker.addEventListener("controllerchange", r, { once: true }),
    );
  return reg.active!;
}

let tabs: ProjectTabs | undefined;
let name = "";
Object.assign(window, {
  /** Joins the project: this tab runs its share of `shards` shards. */
  __join: async (job: { name: string; shards: number; config: WranglerConfig; code: string }) => {
    name = job.name;
    tabs = await joinProjectShards({
      name: job.name,
      shards: job.shards,
      spawn: () => new Worker(new URL("./shard-worker.ts", import.meta.url), { type: "module" }),
      config: job.config,
      code: { bundle: job.code },
      serviceWorker,
      onChange: (owned) => (document.body.dataset.owned = owned.join(",")),
      checkMs: 300,
    });
    return true;
  },
  /** A request to the project's Worker, through the ServiceWorker. */
  __fetch: async (path: string) => {
    const res = await fetch(`/tabs/app/${name}${path}`);
    return { status: res.status, body: await res.text() };
  },
  __leave: () => tabs?.close(),
  /** Joins one more project (`__join` keeps the first): two projects on one ServiceWorker. */
  __joinAnother: async (job: {
    name: string;
    shards: number;
    config: WranglerConfig;
    code: string;
  }) => {
    others.push(
      await joinProjectShards({
        name: job.name,
        shards: job.shards,
        spawn: () => new Worker(new URL("./shard-worker.ts", import.meta.url), { type: "module" }),
        config: job.config,
        code: { bundle: job.code },
        serviceWorker,
        checkMs: 300,
      }),
    );
    return true;
  },
  /** A request to project `project` (default: the joined one), with its init. */
  __request: async (path: string, init: RequestInit = {}, project = name) => {
    // A path from the origin's root (`/tabs/…`) as it is; else under the project's base.
    const res = await fetch(path.startsWith("/tabs/") ? path : `/tabs/app/${project}${path}`, init);
    return { status: res.status, body: await res.text() };
  },
  /**
   * A socket to the project through the ServiceWorker: sends `message`, returns the first reply.
   * `headers`: what the page asks the ServiceWorker to put on the upgrade (a forged one, say).
   */
  __socket: async (
    path: string,
    message: string,
    project = name,
    headers?: [string, string][],
    via: "cellb" | "package" = "cellb",
  ) => {
    type Answer = { ok: boolean; port?: MessagePort; protocol?: string; error?: string };
    const WS = createWebSocketClass(
      headers && via === "package"
        ? // webrun-http-browser's own socket call, which the dispatcher answers for any page of
          // the origin, with the header names exactly as given.
          async (url, protocols) => {
            const { port1, port2 } = new MessageChannel();
            const answer = new Promise<{
              result?: { port: MessagePort; protocol?: string };
              error?: unknown;
            }>((r) => (port1.onmessage = (e) => r(e.data)));
            navigator.serviceWorker.controller?.postMessage(
              { type: "webrun-http:ws-connect", params: { url, protocols, headers } },
              [port2],
            );
            const { result, error } = await answer;
            if (error || !result) throw new Error(String((error as Error)?.message ?? error));
            return { port: result.port, protocol: result.protocol ?? "" };
          }
        : headers
          ? async (url, protocols) => {
              const { port1, port2 } = new MessageChannel();
              const answer = new Promise<Answer>((r) => (port1.onmessage = (e) => r(e.data)));
              navigator.serviceWorker.controller?.postMessage(
                { type: "cells-ws", url, protocols, headers },
                [port2],
              );
              const a = await answer;
              if (!a.ok || !a.port) throw new Error(a.error ?? "refused");
              return { port: a.port, protocol: a.protocol ?? "" };
            }
          : serviceWorkerConnector(),
    );
    const ws = new WS(
      new URL(`/tabs/app/${project}${path}`, location.href).href.replace(/^http/, "ws"),
    );
    const reply = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no reply in 20 s")), 20_000);
      const done = (settle: () => void) => (clearTimeout(timer), settle());
      ws.onopen = () => ws.send(message);
      ws.onmessage = (e) => done(() => resolve(String(e.data)));
      ws.onerror = () => done(() => reject(new Error("socket failed")));
      ws.onclose = (e) => done(() => reject(new Error(`closed ${e.code} before a reply`)));
    });
    ws.close();
    return reply;
  },
});
const others: ProjectTabs[] = [];

// Sockets the test keeps open across its steps (statewalker/cellb.dev#443: one that outlives its
// object's hibernation): `__openSocket(path)` → a handle for `__askSocket` and `__closeSocket`.
const held = new Map<
  number,
  { ws: WebSocket; inbox: string[]; waiters: ((m: string) => void)[] }
>();
let nextSocket = 0;
Object.assign(window, {
  __openSocket: async (path: string) => {
    const WS = createWebSocketClass(serviceWorkerConnector());
    const ws = new WS(new URL(path, location.href).href.replace(/^http/, "ws")) as WebSocket;
    const entry = { ws, inbox: [] as string[], waiters: [] as ((m: string) => void)[] };
    ws.onmessage = (e) => {
      const w = entry.waiters.shift();
      if (w) w(String(e.data));
      else entry.inbox.push(String(e.data));
    };
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("socket failed"));
    });
    held.set(++nextSocket, entry);
    return nextSocket;
  },
  __askSocket: async (id: number, message: string) => {
    const entry = held.get(id);
    if (!entry) throw new Error(`no socket ${id}`);
    entry.ws.send(message);
    return (
      entry.inbox.shift() ??
      (await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no reply in 20 s")), 20_000);
        entry.waiters.push((m) => (clearTimeout(timer), resolve(m)));
      }))
    );
  },
  __closeSocket: (id: number) => {
    held.get(id)?.ws.close();
    held.delete(id);
  },
});

serviceWorker().then(
  () => (document.body.dataset.ready = "true"),
  (e) => (document.body.dataset.error = String(e?.stack ?? e)),
);

// The fragment host's pool of shard workers (joinFragmentShards): fragments at
// /tabs/app/fragments/<id>/…, through the same ServiceWorker router.
let fragmentTabs: FragmentTabs | undefined;
/** The fragments the tests' router routes to, when it is the pool's ingress, and its code. */
let routed: Set<string> | undefined;
let routerCode: string | undefined;
let routerUpdate: Promise<void> = Promise.resolve();
Object.assign(window, {
  /**
   * The fragment host's pool, its requests routed by the tests' router (`router`: its bundled
   * code, test/fixtures/fragments/router) unless the job names its own `ingress`, or
   * `ingress: null` for none (statewalker/cellb.dev#447).
   */
  __joinFragments: async (job: {
    shards: number;
    name?: string;
    ingress?: string | null;
    router?: string;
    routes?: Record<string, { host: `url:${string}` }>;
    format?: "celld" | "workerd";
  }) => {
    if (job.ingress === undefined && !job.router) throw new Error("the router's code is missing");
    routed = job.ingress === undefined ? new Set() : undefined;
    routerCode = job.router;
    const ingress = job.ingress === undefined ? ROUTER : job.ingress;
    fragmentTabs = await joinFragmentShards({
      shards: job.shards,
      name: job.name ?? "fragments",
      ...(ingress !== null ? { ingress } : {}),
      ...(job.routes ? { routes: job.routes } : {}),
      ...(job.format ? { format: job.format } : {}),
      spawn: () =>
        new Worker(new URL("./fragment-shard-worker.ts", import.meta.url), { type: "module" }),
      serviceWorker,
      onChange: (owned) => (document.body.dataset.fragmentsOwned = owned.join(",")),
      checkMs: 300,
    });
    return true;
  },
  __addFragment: async (job: { id: string; config: WranglerConfig; code: string }) => {
    const added = await fragmentTabs?.add(job.id, {
      config: job.config,
      code: { bundle: job.code },
    });
    // The router gets a binding to it: added again with every fragment it routes to, one update
    // at a time (fragments added at once).
    if (routed && !routed.has(job.id)) {
      routed.add(job.id);
      const tabs = fragmentTabs;
      routerUpdate = routerUpdate.then(async () => {
        if (!tabs) return;
        if (tabs.ids().includes(ROUTER)) await tabs.remove(ROUTER);
        await tabs.add(ROUTER, {
          config: routerConfig([...(routed ?? [])]) as WranglerConfig,
          code: { bundle: routerCode ?? "" },
        });
      });
      await routerUpdate;
    }
    return added;
  },
  __removeFragment: (id: string, withData?: boolean) =>
    fragmentTabs?.remove(id, withData ? { withData } : undefined),
  __disableFragment: (id: string) => fragmentTabs?.disable(id),
  __enableFragment: (id: string) => fragmentTabs?.enable(id),
  __fragmentIds: () => (fragmentTabs?.ids() ?? []).filter((id) => id !== ROUTER),
  // statewalker/cellb.dev#261: a fragment's data out of the pool and back.
  __exportFragment: (id: string, handOver?: boolean) =>
    fragmentTabs?.exportData(id, handOver ? { handOver: { at: "now", to: "elsewhere" } } : {}),
  __importFragment: (id: string, files: [string, Uint8Array][], overwrite?: boolean) =>
    fragmentTabs?.importData(id, files, { overwrite }),
  __handedOver: (id: string) => fragmentTabs?.handedOver(id),
  __reactivateFragment: (id: string) => fragmentTabs?.reactivate(id),
  __leaveFragments: () => fragmentTabs?.close(),
});
