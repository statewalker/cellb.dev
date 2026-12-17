---
"@statewalker/cellb": patch
---

Cells on OPFS write fewer, larger chunks (statewalker/cellb.dev#483): adjacent writes SQLite makes one after another to a pool file reach it as one access-handle write. In a private window or a test browser's context each such call is a round trip of 0.4–1 ms whatever its size, and a commit wrote its journal records (three writes each) and pages one by one: the FSM explorer's tests made about 5× fewer calls. Writes still reach the file in SQLite's order, before any other call on the pool and before the code yields.
