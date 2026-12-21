// The scenarios where CellB answers otherwise than the real `workerd serve` (P73,
// test/p73-workerd-serve-conformance.test.ts), and why. Kept apart from the test so the site
// (site/scripts/build-examples.ts) can show them without loading vitest.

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
  // statewalker/cellb.dev#274: what keeps sql-test.js's `default` from passing as on workerd serve.
  "wd-sql-default":
    "workerd's SQLite is patched to pass JSON subtypes through subqueries (patches/sqlite/0005-legacy-subquery-subtypes.patch) and limits compound SELECTs to 5 terms (sqlite3_limit), neither of which node:sqlite can do; workerd serve itself stops at `gc()` (ReferenceError), which the fetch rejection carries",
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
  "wd-actor-cross-context-promise":
    "a promise settled from another request runs its continuation during blockConcurrencyWhile(): JavaScript runs a native promise's reactions when it is resolved, and only workerd's isolate can queue them behind the input lock (statewalker/cellb.dev#339)",
  "wd-websocket-allow-half-open":
    "readyState after a half-open close: CLOSED, as celld, not CLOSING (statewalker/cellb.dev#337)",
  "wd-websocket-handlers": "the onX handler attributes (statewalker/cellb.dev#337)",
  "wd-websocket-send-before-open":
    "send() before accept() does not throw (statewalker/cellb.dev#337)",
  "wd-websocket-send-before-open-legacy":
    "send() before accept(), and InvalidStateError without pedantic_wpt (statewalker/cellb.dev#337)",
  "wd-websocket-send-blob": "send(Blob) sends '[object Blob]' (statewalker/cellb.dev#337)",
};
