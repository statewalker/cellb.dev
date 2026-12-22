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
  // statewalker/cellb.dev#531: names no host's Headers can hold.
  "headers-text-names":
    "workerd's Headers take a name above U+007F, or an empty one (one of code points up to U+00FF held as one byte each, which iterating reads back as UTF-8: `\u00e9` as U+FFFD); CellB's are built over the host's, which refuse any name that is not a token (`TypeError: Invalid header name.`), and so do Node's HTTP server and fetch() (docs/gaps.md)",
  // statewalker/cellb.dev#282, third batch: gaps of cellb's own, filed with their tickets.
  // statewalker/cellb.dev#594: nodejs_compat's `setImmediate` on a Node host is Node's own.
  "node-timers-order":
    "On Node, `setImmediate` (the global) is Node's, run in its event loop's check phase: before the 0 ms timers set before it, where workerd runs it as a 0 ms timer in the order it was set (docs/gaps.md)",
  // statewalker/cellb.dev#584: a global Node.js lacks, which CellB does not add.
  "global-temporal":
    "Node.js (22 and 24) has no `Temporal` and no `Date.prototype.toTemporalInstant`, and CellB adds none: a polyfill is a large dependency (docs/gaps.md)",
  // statewalker/cellb.dev#591: a body's Blob type without blob_standard_mime_type.
  "blob-mime-type-legacy":
    "without blob_standard_mime_type (before 2024-06-03, or with blob_legacy_mime_type) workerd gives a body's Blob its `Content-Type` as it is, for every body the Worker reads; CellB parses it whatever the project's flags: the requests and responses Worker code receives are a new project's, whose flags it would read (docs/gaps.md)",
  // statewalker/cellb.dev#591: a Blob's string parts without blob_string_parts_usvstring.
  "blob-string-parts":
    "workerd keeps a lone surrogate in a Blob's string part as WTF-8 (ED A0 80) until blob_string_parts_usvstring (2027-01-26); CellB's Blob is the host's, which converts it as USVString (EF BF BD): a Blob class of CellB's own would not be the class of the Blobs a body's `blob()`, `slice()` or `structuredClone()` make (`blob.constructor === Blob`) (docs/gaps.md)",
  // statewalker/cellb.dev#569: what CellB does not refuse at global scope yet.
  "modules-global-scope-random":
    "`crypto.getRandomValues()`, `randomUUID()` and `subtle.generateKey()` at global scope give random values: CellB's Worker code has the realm's `crypto`, which does not know its Worker's global scope (docs/gaps.md)",
  "modules-global-scope-bindings":
    "`env.KV` is undefined at global scope: CellB's `env` holds only the project's vars until its runtime exists, where workerd's holds the binding, whose calls throw there (docs/gaps.md)",
  // statewalker/cellb.dev#274: a method kj knows that the Fetch standard forbids.
  "request-flags-trace":
    "workerd's Request takes TRACE (kj knows it); the host's Request, over which CellB's is built, refuses it as a forbidden method (Node: `'TRACE' HTTP method is unsupported.`, Chromium alike), and so does every Fetcher's request",
};
