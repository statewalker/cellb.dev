---
"@statewalker/cellb": patch
---

`ctx.storage.sql` refuses the pragmas workerd's SQLite authorizer refuses, with workerd's error (`not authorized: SQLITE_AUTH`; statewalker/cellb.dev#281). The following stay allowed:
- the read-only pragmas `data_version`, `quick_check`, `table_list`, `table_info`, `table_xinfo`, `index_list`, `index_info`, `index_xinfo`, `foreign_key_list`, `foreign_key_check` and `optimize`;
- `foreign_keys`, `defer_foreign_keys`, `case_sensitive_like`, `ignore_check_constraints`, `legacy_alter_table`, `recursive_triggers` and `reverse_unordered_selects`, which can be read or set to a boolean;
- the same names as table-valued `pragma_*` functions.

Anything else is refused: `page_count`, `auto_vacuum`, `journal_mode`, `page_size`, a write to a read-only pragma, and a non-boolean value. Code that worked on CellB but would fail on workerd now fails on both, and user SQL can no longer change how the runtime keeps the file.
