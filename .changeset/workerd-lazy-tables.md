---
"@statewalker/cellb": patch
---

workerd format: `_cf_KV` and `_cf_METADATA` are created on first use, as workerd creates them (statewalker/cellb.dev#279): `_cf_KV` with the first KV write, `_cf_METADATA` with the first alarm. Opening or only reading an object no longer writes to it (no batch uploaded, no 2 extra pages), and the name CellB records for alarms goes in with the alarm.
