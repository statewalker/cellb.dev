import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it, vi } from "vitest";
import { projectDir } from "../conformance/projects.js";
import {
  alignDocumentedDifferences,
  type Exchange,
  runScenario,
  scenarios,
  type Target,
  withContentLength,
} from "../conformance/scenarios.js";
import { createWebSocketClass } from "../src/index.js";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";
import { startReferenceServer } from "./ws-reference-server.js";

// CellB in workerd's storage format (workerd's ids and tables) must answer as the real workerd
// answered: conformance/golden-workerd-serve, recorded by conformance/record-workerd-serve.ts
// with `workerd serve` on each project's own wrangler.jsonc (statewalker/cellb.dev#269).
// What still differs is pinned in `differs` below with its reason; a pinned scenario that starts
// to agree turns red, so the list only shrinks.
const dir = join(__dirname, "../conformance/golden-workerd-serve");
const golden = (name: string) =>
  JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")) as { transcript: Exchange[] };

/**
 * Scenarios where CellB answers otherwise than workerd serve, and why. The CELLD ones are
 * scenarios where celld and workerd disagree (record-workerd-serve.ts lists them) and CellB
 * follows celld, whatever the storage format (statewalker/cellb.dev#269).
 */
const CELLD = (what: string) => `cellb follows ${what}`;
export const differs: Record<string, string> = {
  d1: CELLD("celld's D1 (Miniflare's simulator) where workerd serve has its own D1"),
  "d1-details": CELLD("celld's D1 (Miniflare's simulator) where workerd serve has its own D1"),
  "sql-ingest": CELLD("celld's D1 (Miniflare's simulator) where workerd serve has its own D1"),
  "kv-details": CELLD("celld's KV code where workerd serve has its own KV"),
  "queues-api": CELLD("celld's queue code where workerd serve has its own queues"),
  "queues-details": CELLD("celld's queue code where workerd serve has its own queues"),
  workflow: CELLD("celld's workflow engine where workerd serve has its own"),
  "workflow-api": CELLD("celld's workflow engine where workerd serve has its own"),
  "static-assets": CELLD("celld's static assets where workerd serve has its own"),
  "assets-api": CELLD("celld's static assets where workerd serve has its own"),
  "assets-force": CELLD("celld's static assets where workerd serve has its own"),
  "assets-drop": CELLD("celld's static assets where workerd serve has its own"),
  "r2-api": CELLD("celld's R2 where workerd serve has its own"),
  "r2-details": CELLD("celld's R2 where workerd serve has its own"),
  "do-ids": CELLD(
    "celld's wording and behaviour of the Workers and Durable Object APIs, where workerd's differs",
  ),
  "storage-details": CELLD(
    "celld's wording and behaviour of the Workers and Durable Object APIs, where workerd's differs",
  ),
  "worker-details": CELLD(
    "celld's wording and behaviour of the Workers and Durable Object APIs, where workerd's differs",
  ),
  "miniflare2-details": CELLD(
    "celld's wording and behaviour of the Workers and Durable Object APIs, where workerd's differs",
  ),
  "miniflare2-details-relative-url": CELLD(
    "celld's wording and behaviour of the Workers and Durable Object APIs, where workerd's differs",
  ),
  "wd-sql": CELLD(
    "celld's wording and behaviour of the Workers and Durable Object APIs, where workerd's differs",
  ),
  "wd-sql-default": CELLD(
    "celld's wording and behaviour of the Workers and Durable Object APIs, where workerd's differs",
  ),
  "wd-actor-block-concurrency-timer": CELLD(
    "celld's wording and behaviour of the Workers and Durable Object APIs, where workerd's differs",
  ),
  "wd-actor-fetch-rejection": CELLD(
    "celld's wording and behaviour of the Workers and Durable Object APIs, where workerd's differs",
  ),
  "wd-actor-stub": CELLD(
    "celld's wording and behaviour of the Workers and Durable Object APIs, where workerd's differs",
  ),
  "ws-details": CELLD("celld's WebSocket behaviour, where workerd's differs"),
  wsclient: CELLD("celld's WebSocket behaviour, where workerd's differs"),
  "wd-websocket-constructor-gaps": "the host's own WebSocket classes (as in docs/gaps.md)",
  // statewalker/cellb.dev#282, third batch: gaps of cellb's own, filed with their tickets.
  "wd-sql-cursor-close":
    "no SQLITE_LOCKED while a stepped cursor is open (statewalker/cellb.dev#338)",
  "wd-actor-cross-context-promise":
    "a settlement from another request runs during blockConcurrencyWhile() (statewalker/cellb.dev#339)",
  "wd-websocket-allow-half-open":
    "readyState after a half-open close: CLOSED, as celld, not CLOSING (statewalker/cellb.dev#337)",
  "wd-websocket-handlers": "the onX handler attributes (statewalker/cellb.dev#337)",
  "wd-websocket-send-before-open":
    "send() before accept() does not throw (statewalker/cellb.dev#337)",
  "wd-websocket-send-before-open-legacy":
    "send() before accept(), and InvalidStateError without pedantic_wpt (statewalker/cellb.dev#337)",
  "wd-websocket-send-blob": "send(Blob) sends '[object Blob]' (statewalker/cellb.dev#337)",
};

async function target(name: string): Promise<Target> {
  const { runtime } = await loadNodeProject(projectDir(name), {
    openSql: nodeSqliteOpener(),
    files: new MemFilesApi(),
    format: "workerd",
  });
  const WS = createWebSocketClass((url, p) => runtime.connectWebSocket(url, p));
  return {
    origin: "http://127.0.0.1:18702",
    fetch: async (req) => withContentLength(req, await runtime.fetch(req)),
    websocket: (url) =>
      new Promise((resolve, reject) => {
        const ws = new WS(url);
        const queue: unknown[] = [];
        const waiters: ((v: unknown) => void)[] = [];
        ws.onmessage = (e: MessageEvent) =>
          waiters.length ? (waiters.shift() as (v: unknown) => void)(e.data) : queue.push(e.data);
        ws.onerror = () => reject(new Error("websocket error"));
        ws.onopen = () =>
          resolve({
            send: (m: string) => ws.send(m),
            next: () =>
              queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r)),
            close: () => ws.close(),
          });
      }),
  };
}

vi.setConfig({ maxConcurrency: 4 });
describe.concurrent("P73 cellb in workerd's format vs recorded workerd serve", () => {
  for (const name of Object.keys(scenarios).filter((n) => existsSync(join(dir, `${n}.json`)))) {
    const scenario = scenarios[name];
    const wait =
      (scenario.settleMs ?? 1500) +
      scenario.steps.reduce((n, s) => n + ("waitMs" in s ? s.waitMs : 0), 0);
    (differs[name] ? it.fails : it)(
      differs[name] ? `${name} — differs: ${differs[name]}` : name,
      async () => {
        const expected = golden(name);
        const ref = scenario.wsServer ? await startReferenceServer() : undefined;
        try {
          const t = await target(name);
          t.wsServer = ref ? `ws://127.0.0.1:${ref.port}` : undefined;
          const transcript = await Promise.race([
            runScenario(t, scenario),
            new Promise<never>((_, rej) =>
              setTimeout(() => rej(new Error("scenario timed out")), wait + 15_000),
            ),
          ]);
          expect(alignDocumentedDifferences(transcript, expected.transcript)).toEqual(
            expected.transcript,
          );
        } finally {
          await ref?.close();
        }
      },
      wait + 30_000,
    );
  }
});
