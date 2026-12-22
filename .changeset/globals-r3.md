---
"@statewalker/cellb": minor
---

More of what Worker code sees is workerd 1.20261217.1's (statewalker/cellb.dev#274):

- On Node, Worker code has `self`, its global scope, as on workerd: `self === globalThis`
  (`self.self` and `globalThis.self` too), in a project loaded from its sources, a `cellb build`
  folder and a Worker a Worker Loader loads. Node's realm itself still has no `self`.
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
