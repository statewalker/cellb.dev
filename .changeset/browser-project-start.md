---
"@statewalker/cellb": patch
---

A project starts faster in a browser tab (statewalker/cellb.dev#468): about 190 ms of its ~0.86 s start on a fresh origin. `browserProjectRuntime` starts its OPFS pool with 16 slots, `sahpoolOpener`'s default, instead of 64. The pool still grows as cells open, ahead of need. The record of class migrations is written in one transaction, its schema included, so a fresh project commits once instead of five times.
