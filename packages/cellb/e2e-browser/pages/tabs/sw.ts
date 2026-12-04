/// <reference lib="webworker" />
// The router of every project under /tabs/app/<name>/, fed by the shard workers of the open tabs.
// Its own URL's query sets router options (each test context registers its own):
//   ?strip=1                      stripBase
//   ?root=<name>&host=<page>&wait=<ms>
//                                 a root project, with a host page for navigations no tab serves
import { installProjectRouter } from "../../../src/browser.js";

declare const self: ServiceWorkerGlobalScope;
self.addEventListener("install", () => void self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
// Test hooks (statewalker/statewalker-platform#135), listening before the router so they can keep
// a tab's fragment table from it:
//   { type: "test:drop-tables", ms }     tables dropped for `ms`, unanswered: a router that
//                                        acknowledges later than a tab waits;
//   { type: "test:swallow-tables", on }  tables answered but never given to the router: a router
//                                        that routes on a stale table (requests reach the shards).
let dropTablesUntil = 0;
let swallowTables = false;
self.addEventListener("message", (e: ExtendableMessageEvent) => {
  const m = e.data as { type?: string; ms?: number; on?: boolean } | undefined;
  if (m?.type === "test:drop-tables" || m?.type === "test:swallow-tables") {
    if (m.type === "test:drop-tables") dropTablesUntil = Date.now() + (m.ms ?? 0);
    else swallowTables = !!m.on;
    e.stopImmediatePropagation();
    e.ports[0]?.postMessage(true);
    return;
  }
  if (m?.type !== "cellb:fragment-table") return;
  if (Date.now() < dropTablesUntil) e.stopImmediatePropagation();
  else if (swallowTables) {
    e.stopImmediatePropagation();
    e.ports[0]?.postMessage({ ok: true });
  }
});
const q = new URL(self.location.href).searchParams;
const root = q.get("root");
installProjectRouter(self, {
  basePath: "/tabs/app/",
  stripBase: q.has("strip"),
  root: root
    ? {
        name: root,
        // The fixture's own files stay the page's, and so do Vite's: a controlled client (the
        // shard workers) sends every request to this worker, whatever its path, its module
        // imports included. These are Vite's own paths: a Vite that adds another would send it
        // to the root project, and only the root-mode tests would fail (hanging on that import).
        passthrough: [
          "/@fs/",
          "/@vite/",
          "/@id/",
          "/node_modules/",
          "/src/",
          "/tabs/index.html",
          "/tabs/main.ts",
          "/tabs/sw.ts",
          "/tabs/shard-worker.ts",
          "/tabs/host.html",
        ],
        hostPage: q.get("host") ?? undefined,
        hostWaitMs: Number(q.get("wait") ?? 2_000),
      }
    : undefined,
});
