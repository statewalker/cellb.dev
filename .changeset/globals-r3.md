---
"@statewalker/cellb": minor
---

More of what Worker code sees is workerd 1.20261217.1's (statewalker/cellb.dev#274):

- On Node, Worker code has `self`, its global scope, as on workerd: `self === globalThis`
  (`self.self` and `globalThis.self` too), in a project loaded from its sources, a `cellb build`
  folder and a Worker a Worker Loader loads. Node's realm itself still has no `self`.
- `MessageChannel` and `MessagePort` are globals of Worker code only under
  `expose_global_message_channel` (on from 2025-08-15), and the Performance classes
  (`PerformanceMark`, `PerformanceObserver`…) only under `enable_global_performance_classes` or
  `enable_nodejs_perf_hooks_module` (implied by nodejs_compat from 2026-03-17), as on workerd;
  `EventCounts` never is. Projects dated earlier no longer get a `warnings` line for either flag.
- Under nodejs_compat a project's `process` reports workerd's Node.js version for its flags,
  not the host's: `v24.22.2` (`process.versions.node` `24.22.2`, the other components empty)
  from 2026-11-24 (`nodejs_process_version_24`), `v22.23.4` before, and neither `version` nor
  `versions` without `enable_nodejs_process_v2`, on Node (a view of the host's `process`) as in
  a browser (CellB's own, which said `v22.0.0`). `globalThis.process` and `self.process` are the
  bundle's `process`, and assigning one replaces the other, as on workerd, never the host's.
- Worker code has `URLPattern` on every host, as on workerd: the host's, else (Node.js 22) a
  polyfill, never installed in the host realm. In a browser a project dated before 2026-12-01
  (or with `no_temporal`) no longer sees the browser's `Temporal`.
- `setTimeout()` and `setInterval()` return what workerd's return for the project: node:timers'
  `Timeout` under `enable_nodejs_global_timers` (implied by nodejs_compat from 2026-02-10, so
  for new projects), with `ref()`, `unref()`, `hasRef()`, `refresh()`, `close()` and the timer's
  number as its primitive value, in a browser as on Node (which gave Node's own `Timeout`);
  numbers without it, on Node too. `clearTimeout()` and `clearInterval()` take either form. The
  errors for a callback that is no function, the delays past 2³¹−1 ms and
  `util.promisify(setTimeout)` follow the same mode, and `globalThis.setTimeout` is
  `setTimeout`. The timers still wait for the input gate, and log what their callback throws.
- Worker code's timers and `self` are one writable property each, as on workerd's global
  object: `globalThis.setTimeout = f` (as fake timers do) is what `setTimeout()` calls, and stays
  the bundle's, never the host realm's; a module declaring such a name itself still reads the
  global one through `globalThis.setTimeout`.
- A body's Blob (`blob()` of a `Request` or a `Response`) has workerd's type: the
  `Content-Type` parsed and serialized as workerd's MimeType does, its parameter values in their
  case (`text/plain;charset=UTF-8` for a string body, which was `text/plain;charset=utf-8`).
- `connect()` to an address the network refuses, at port 80 or 443 (as `host:80` or
  `{ hostname, port: 443 }`), rejects with workerd's error and its hint: "… It looks like you
  might be trying to connect to a HTTP-based service — consider using fetch instead".
- `structuredClone(Cloudflare)`, or of anything holding the `Cloudflare` global, throws
  workerd's `DataCloneError`: 'Could not serialize object of type "Cloudflare". This type does
  not support serialization.'
- A flag a project names that its date turns on anyway gets `workerd serve`'s warning on the
  host's log (`log`, else `console.warn`): "service <name>: The compatibility flag
  nodejs_compat became the default as of 2026-08-04 so does not need to be specified anymore."
- A `compatibility_date` `workerd serve` refuses (one after today, UTC by the host's clock, one
  after 2026-12-31, the newest workerd 1.20261217.1 supports, or one it cannot parse) is named in
  `unsupported` with workerd's words, as `compatibility_date: <date> (workerd refuses it: …)`.
  The project still runs.

Nothing stored changes.
