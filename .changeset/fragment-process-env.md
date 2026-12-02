---
"@statewalker/cellb": patch
---

Fragment host on Node: each `nodejs_compat` project reads its own text vars from `process.env` (statewalker/cellb.dev#242). Its bundle's global `process` and `node:process` are the real process but for `env`, so two projects with the same var names no longer see each other's values, and a removed project's vars do not stay in the host's `process.env`. `loadProject` takes this as `processEnv: "own"`; the default (`"shared"`) is unchanged.
