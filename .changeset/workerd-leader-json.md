---
"@statewalker/cellb": minor
---

The workerd-format bucket follows workerd 1.20261207: an object's leader record is `v1/do/<namespace>/<actor>/leader.json` (it was `own.json`, same fields), so CellB and workerd 1.20261207 nodes share a cluster. Buckets written by CellB 0.17 to 0.22 keep their data: with no `leader.json`, a node takes the object over from its `own.json` (refused while a live node holds it) and advances that record too, so a node still on an older CellB sees the object was taken over. Upgrade every node of a cluster together: an older node reads only `own.json`, and workerd 1.20261207 reads none of it (objects only a 1.20261129 workerd wrote start empty there).
