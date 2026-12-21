---
"@statewalker/cellb": minor
---

Compatibility flags: a project's `compatibility_date` and `compatibility_flags` compile as
workerd 1.20261217.1 compiles them (each flag on from its date unless its disable name is given,
the flags others imply from a date), and every flag CellB acts on follows that, by date and by
name (statewalker/cellb.dev#274):

- `nodejs_compat` is on from compatibility date 2026-08-04 (`no_nodejs_compat`, and
  `no_nodejs_compat_v2` for the implied `nodejs_compat_v2`, turn it off), so a new project gets
  `node:*` without naming it; `process.env` holds the text `vars` where nodejs_compat implies
  `nodejs_compat_populate_process_env` (not under `nodejs_compat_v2` alone).
- `nodejs_als` alone gives `node:async_hooks` (on Node, Node's own, and only that module).
- Worker code gets workerd's `navigator` and `Navigator` from 2022-03-21 (`global_navigator`):
  `userAgent` `Cloudflare-Workers`, `hardwareConcurrency` 1, `platform` "", `sendBeacon()`
  through the Worker's `fetch`, `language`/`languages` from 2025-05-19
  (`enable_navigator_language`), read-only properties; none before (or with
  `no_global_navigator`). A bundle substitutes `globalThis.navigator` too, and keeps it
  assignable; an in-browser site substitutes the bare names only.
- A WebSocketPair's ends and `new WebSocket()` clients start with `binaryType` "blob" from
  2026-03-17 (`websocket_standard_binary_type`), else "arraybuffer".
- `storage.deleteAll()` deletes the alarm from 2026-02-24 (`delete_all_deletes_alarm`),
  `delete_all_preserves_alarm` keeps it.
- `createProjectRuntime(...).unsupported` reports a flag named both ways, which workerd refuses.

docs/workerd-matrix.md gains a "Compatibility flags" section: every flag of the pinned workerd
(parsed from a verbatim copy of its `compatibility-date.capnp`) with CellB's status and the
precise difference where a Worker can tell. Nothing stored changes.
