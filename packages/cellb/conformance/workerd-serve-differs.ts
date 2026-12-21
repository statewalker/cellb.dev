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
  // statewalker/cellb.dev#274: what keeps sql-test.js's `default` from passing as on workerd serve.
  "wd-sql-default":
    "workerd's SQLite is patched to pass JSON subtypes through subqueries (patches/sqlite/0005-legacy-subquery-subtypes.patch) and limits compound SELECTs to 5 terms (sqlite3_limit), neither of which node:sqlite can do; workerd serve itself stops at `gc()` (ReferenceError), which the fetch rejection carries",
  // Not a WebSocket difference: workerd serve with a wrangler.jsonc connects only to public
  // addresses (its docs' cloudflare-compat.md), so its socket to the 127.0.0.1 reference server
  // never opens and nothing is stored. CellB lets Worker code reach loopback (#388).
  wsclient: "loopback: workerd serve refuses to connect to 127.0.0.1, CellB connects",
  // statewalker/cellb.dev#282, third batch: gaps of cellb's own, filed with their tickets.
  "wd-actor-cross-context-promise":
    "a promise settled from another request runs its continuation during blockConcurrencyWhile(): JavaScript runs a native promise's reactions when it is resolved, and only workerd's isolate can queue them behind the input lock (statewalker/cellb.dev#339)",
};
