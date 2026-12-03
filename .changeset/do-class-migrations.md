---
"@statewalker/cellb": minor
---

Durable Object class migrations are applied as on Cloudflare (#182). `renamed_classes` keeps every object of a class, with its storage, under the new name, and names keep reaching the same ids. `deleted_classes` deletes the class's objects (their files on Node; a store that cannot delete them reports it in `unsupported`), and a binding to a deleted class is refused. Each tag is applied once per project and recorded with the project's data (`__cellb/migrations`), so restarts and reloads do not apply it again.

Migration note: this changes stored data and does not run backwards. A project that already renamed a class while CellB reported `renamed_classes` as unsupported wrote its new objects under the new name. After this release, the new name reaches the objects of the old one instead.

A project whose config already lists `deleted_classes` (which CellB used to report as kept) has that class's data deleted at its first start after upgrading. A host whose cells live in a bucket keeps no record across starts, so it needs every renaming or deleting migration kept in the config, and reports this in `unsupported`.
