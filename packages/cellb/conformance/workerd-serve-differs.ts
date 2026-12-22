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
  // A stream body's length: CellB knows a Blob's, not the stream the host's Blob makes.
  "fetcher-crossing-lengths":
    "`blob.stream()` crosses a Fetcher as `transfer-encoding: chunked`, not with its `content-length`: CellB does not know its length, the host's Blob makes it (docs/gaps.md)",
  // statewalker/cellb.dev#282, third batch: gaps of cellb's own, filed with their tickets.
  // statewalker/cellb.dev#594: nodejs_compat's `setImmediate` on a Node host is Node's own.
  "node-timers-order":
    "On Node, `setImmediate` (the global) is Node's, run in its event loop's check phase: before the 0 ms timers set before it, where workerd runs it as a 0 ms timer in the order it was set (docs/gaps.md)",
  // statewalker/cellb.dev#274: a method kj knows that the Fetch standard forbids.
  "request-flags-trace":
    "workerd's Request takes TRACE (kj knows it); the host's Request, over which CellB's is built, refuses it as a forbidden method (Node: `'TRACE' HTTP method is unsupported.`, Chromium alike), and so does every Fetcher's request",
};
