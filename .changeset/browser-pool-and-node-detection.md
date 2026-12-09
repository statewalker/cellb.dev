---
"@statewalker/cellb": patch
---

Two browser fixes, found by the Flue example's Chromium suite on CellB 0.23 (statewalker/cellb.dev#396):

- **The OPFS pool no longer hangs when one slot never comes.** A growth step asked for 16 slots at once and waited for all of them. In Chromium one `createSyncAccessHandle` could stay pending for good, and every cell waiting for room waited with it, so 32 concurrent Flue conversations hung (from 0.21.0, when the project's migrations record started shifting the pool's timing). Slot requests are now tracked one by one, at most 16 slots at a time, and slots already asked for count toward what a waiter needs; a waiter goes on as soon as the slots it needs are there, and a request still pending after 30 s stops counting, costing only its own slot. A pool that cannot grow (requests failing or adding nothing) stops asking, and the open fails with "SAH pool is full" as before.
- **A browser tab is no longer taken for Node 22.** CellB warned in every tab that "AsyncLocalStorage runs on async_hooks in this Node (v22.0.0)" (from 0.17.0), because its own browser `node:process`, and unenv's, report `versions.node`. Only real Node, with `process.release.name === "node"`, is now checked for async_hooks.
