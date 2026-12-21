---
"@statewalker/cellb": patch
---

R2 on workerd's engine: the store's lock now excludes every runtime over the store, as `workerd serve`'s file lock does, not only the calls of one instance: a Web Lock in browsers (tabs and workers of the origin), an exclusively created lock file `r2/tmp/lock` on Node (processes and shards over one data directory), taken over when its holder is gone (Fixes statewalker/cellb.dev#519). Nothing stored changes: the file exists only while the lock is held.
