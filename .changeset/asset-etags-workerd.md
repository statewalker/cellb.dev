---
"@statewalker/cellb": patch
---

A static asset's ETag is now `workerd serve`'s: `"<hash of the path>-<size>-<mtime in ns>"` in hex (services/assets/mod.rs: Rust's `DefaultHasher`, SipHash-1-3, of the path, then the file's size and modification time). Node projects take the mtime from the files, to the nanosecond; projects read from a FilesApi (the browser) from its milliseconds. A file dated before 1970 hashes its time as 0, as workerd's does. A file CellB has no mtime for (bytes given without one) keeps the SHA-256 of its bytes. `AssetFiles` values may now be `{ bytes, modified }` as well as bytes (`assetBytes()` reads either); `readAssetDirectory` returns `{ bytes, modified }`. Nothing stored changes.
