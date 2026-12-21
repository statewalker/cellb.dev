---
"@statewalker/cellb": patch
---

A fleet bucket kept as files (`filesApiObjectStore`, the browser's OPFS bucket) stores every key workerd serve stores: a key with an empty segment (the empty key, `a//b`, `a/`), a segment too long for a file name, or both a file and a directory (`a` and `a/b`) is kept at `.cellb-keys/<hex>~` and round-trips through put, get, list and delete, where it was refused or lost before (Fixes statewalker/cellb.dev#509). Every other key keeps its file, so existing buckets read as before; deleting a key no longer removes a directory of other keys of that name.
