# CamelRun on CellB

`@statewalker/camelrun-example`: [CamelRun](https://github.com/qaml-ai/run) (MIT), a self-hosted
API that runs AI agents on Workers, on CellB in Node and in Chromium. It is a large third-party
workload for CellB: eleven Durable Object classes, R2, a queue, alarms, a WebAssembly sandbox,
WebSockets and event streams. Everything runs offline, against CamelRun's own scripted model
(`mock/default`) and `@statewalker/fake-openai`.

## Run it

```sh
cd examples
pnpm install                # the examples' own workspace
cd camelrun
pnpm run checkout           # CamelRun into .camelrun, at the checked revision, and its build
pnpm start                  # CamelRun on http://localhost:8788
pnpm test                   # the checks in Node
pnpm test:browser           # the same checks in Chromium (needs CellB after 0.30.0, see below)
```

`pnpm start` prints where its admin key is. Create a tenant with it, then use the tenant's key:

```sh
ADMIN=$(node -p 'require("./.work/start/secrets.json").ADMIN_SECRET')
KEY=$(curl -s localhost:8788/v2/tenants -H "x-admin-key: $ADMIN" -H 'content-type: application/json' \
  -d '{"name":"me","initialCreditsUsd":5}' | node -p 'JSON.parse(require("fs").readFileSync(0)).apiKey')
curl -s -X PUT localhost:8788/v2/agents/chat -H "authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d '{"model":"mock/default","builtins":["codemode"]}'
curl -s localhost:8788/v2/agents/chat/runs -H "authorization: Bearer $KEY" \
  -H 'content-type: application/json' \
  -d '{"prompt":"[CALL:codemode {\"code\":\"return 6 * 7\"}]","wait":true}'
```

The scripted model calls the tools a prompt names (`[CALL:<tool> <JSON arguments>]`) and echoes
anything else. For a real model, give the tenant a provider key
(`PUT /v2/providers/openrouter`), as CamelRun's documentation describes.

## What it checks

`test/scenario.ts` makes the same calls on both hosts:

| | Node | Chromium |
|---|---|---|
| An agent answers; its event stream replays the run | yes | yes |
| Code mode: the model's JavaScript in CamelRun's QuickJS sandbox | yes | yes |
| File tools, on a versioned repository | yes | yes |
| Four agents at once, each with its own answer | yes | yes |
| A tool on the caller's side, over a WebSocket | yes | yes |
| A schedule, fired by an alarm | yes | yes |
| Anthropic's SDK on CamelRun's `/anthropic` | yes | yes |
| Agents and history after a restart | yes (files) | yes (OPFS) |
| An OpenAI-compatible model, with the tenant's key | yes | not checked |
| The `bash` tool | no | no |

**`bash`** needs a Linux container (`ctx.container`), and this example gives CellB no container
engine. In Node it also works through CamelRun's own daemon, `camelfsd`
(`CAMELFS_BACKEND=http`), which runs the commands on the host without isolation; this example does
not start it. Not checked either: a hosted model, voice, channels and the browser tools.

**Chromium needs CellB after 0.30.0.** CamelRun encrypts with `additionalData: undefined`, which
Chromium's WebCrypto refuses and workerd accepts; CellB makes them agree since
statewalker/cellb.dev#655. Until that release, run the `examples` workflow with `cellb: packed`.

## How it loads

CamelRun ships a configuration for celld (`v2/self-host/wrangler.celld.jsonc`), and
`src/project.ts` uses it with its self-host bundle: it takes out the container, adds the secrets,
and gives the folder to `loadProject`. For the browser, `cellb build` writes that folder to
`browser/public/app`, secrets included, so it is for local use only.

Each `pnpm test` makes new secrets. `pnpm start` keeps its own in `.work/start`, with its data:
what CamelRun stored opens again only with the same ones.

Checked with CamelRun `d781d27` (`CAMELRUN_REF` picks another revision, `CAMELRUN_DIR` another
checkout).
