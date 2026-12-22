---
"@statewalker/cellb": minor
---

R2 without a fleet bucket now runs on `workerd serve`'s own R2 engine (workerd's `r2.js`, vendored unchanged at v1.20261217.1) over a port of workerd's local bucket store, and stores exactly the files `workerd serve --data-dir` stores in `r2/` (`lock`, `objects/<MD5 of bucket/key>`, `blobs/`, `uploads/`, `tmp/`): one store for every bucket. ETags are R2's (`md5`, `md5(md5s)-N` for multipart objects and puts over 8 MiB), `version` is the MD5 of the store's version, and the SHA checksums a put names are kept in `checksums` (Fixes statewalker/cellb.dev#508). The binding in front of the engine checks what workerd's C++ binding checks (`SHA-256 is 64 hex characters, not 2`, `You cannot specify multiple hashing algorithms.`, range and part-number errors). R2 on a fleet bucket keeps celld's layout.

**Migration.** Buckets in CellB's earlier layout (`r2/<bucket>/objects`, `meta`, `multipart`) are moved to `r2-pre-workerd/<bucket>/` on first open and their objects written into the new store, with their content, metadata, upload time and ETag (an earlier multipart object, which had none, gets `<MD5 of its MD5>-1`); versions change, open multipart uploads are dropped. **Rollback:** stop CellB, move `r2-pre-workerd/<bucket>/` back to `r2/<bucket>/` and remove `r2/{lock,objects,blobs,uploads,tmp}`; objects written since are lost.
