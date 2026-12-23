---
"@statewalker/cellb": minor
---

`node:zlib` works in browser bundles under `nodejs_compat` (statewalker/cellb.dev#647), where every call threw: zlib, gzip and raw deflate, one-shot (`deflateSync`, `gunzip`…) and as streams (`createInflate`…), with Node.js's options, errors, `info`, `bytesWritten`, trailing data and gzip members, `crc32` and `constants`. Brotli and Zstandard functions load and throw when called. New dependencies: `pako` and `readable-stream`. Nothing stored changes.
