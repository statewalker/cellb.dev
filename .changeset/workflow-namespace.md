---
"@statewalker/cellb": minor
---

A Workflow's instances are kept where `workerd serve` keeps them, `workflows/miniflare-workflows-<name>/`, with the ids it gives them: each goes on with the other's instances, and an instance can move between them. Instances stored under the earlier key, which held the Worker's name, move in at the next start with their alarms (on a bucket and over shards they keep it, so a browser fragment host refuses to import instances of a single runtime) (statewalker/statewalker-root#1220).
