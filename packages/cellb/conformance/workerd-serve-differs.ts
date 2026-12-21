// The scenarios where CellB answers otherwise than the real `workerd serve` (P73,
// test/p73-workerd-serve-conformance.test.ts), and why. Kept apart from the test so the site
// (site/scripts/build-examples.ts) can show them without loading vitest.

/** Scenarios where CellB answers otherwise than workerd serve, and why. */
export const differs: Record<string, string> = {
  // statewalker/cellb.dev#274: what keeps sql-test.js's `default` from passing as on workerd serve.
  "wd-sql-default":
    "workerd's SQLite is patched to pass JSON subtypes through subqueries (patches/sqlite/0005-legacy-subquery-subtypes.patch) and limits compound SELECTs to 5 terms (sqlite3_limit), neither of which node:sqlite can do; workerd serve itself stops at `gc()` (ReferenceError), which the fetch rejection carries",
  // statewalker/cellb.dev#339: holding these resolvers would take replacing Worker code's `Promise`.
  "do-cross-request-promises-executor":
    "new Promise(executor)'s and a Promise subclass's resolvers, called from another request, settle at once: CellB keeps Worker code's Promise the realm's own, whose identity code relies on (p.constructor === Promise), so it cannot hold them as workerd holds their reactions (docs/gaps.md)",
  // A stream body's length: CellB knows a buffer's, not a host stream's.
  "fetcher-crossing-lengths":
    "a stream whose length workerd knows (blob.stream(), a Response's body made from a buffer) crosses a Fetcher as `transfer-encoding: chunked`, not with its `content-length`: CellB knows the length of a buffer body only (docs/gaps.md)",
  // statewalker/cellb.dev#282, third batch: gaps of cellb's own, filed with their tickets.
};
