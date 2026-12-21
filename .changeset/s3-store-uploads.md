---
"@statewalker/cellb": minor
---

The S3 object store (`s3ObjectStore`) takes S3's multipart uploads, as `ObjectStore.uploads` (`MultipartUploads`: `begin`, `part`, `complete`, `abort`, `parts`), which workerd's R2 engine uses on a workerd cluster's bucket; a refusal it cannot map otherwise is an `ObjectStoreRefusal` with S3's status and code (`NoSuchUpload`, `InvalidPart`, `EntityTooSmall`, …). Two fixes on every S3 request: a query parameter without a value (`?uploads`, an empty `prefix=`) is signed as S3 expects (S3 refused such requests, `SignatureDoesNotMatch`), and only `GET` and `HEAD` are sent with the cache mode `no-store`, which made `fetch` add `Cache-Control: no-cache` to every `PUT`, so that S3 stored it with each object (an R2 object served it back as its `httpMetadata.cacheControl`). Objects already stored keep it.

R2 reads, lists and deletes a key of any characters: the request to workerd's engine carries the key in a header, now as UTF-8, as workerd's binding sends it (a key beyond Latin-1 failed with a `TypeError`).
