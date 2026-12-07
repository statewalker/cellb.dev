# Cloudflare OS, locally and offline: workerd and CellB

[Cloudflare OS](https://github.com/cloudflare/cloudflare-os) (Apache-2.0) is Cloudflare's agent
workspace on Workers: a chat agent that writes and runs code, per-user apps ("gadgets") in Dynamic
Workers, and gatekeepers to outside services. This example runs its backend on a laptop with no
Cloudflare account and no network:

- on **workerd**, through Wrangler (its own `pnpm run-local`, or wrangler's test harness);
- on **CellB** in Node, as far as CellB goes today (below);
- against the **scripted model** of statewalker-ai (`src/fake-model.ts`, copied from
  `packages/ai-conformance/src/model.ts`), so a chat turn is deterministic;
- with local stand-ins for **Cloudflare Access** and **AI Gateway**, and for the Workers AI REST
  API.

The research behind it, with the list of every Cloudflare service Cloudflare OS uses and its local
status, is `subjects/runtimes/research/cloudflare-os-local.md` in statewalker-root
(statewalker/statewalker-root#608).

## Run it

```sh
cd examples
pnpm install                        # the examples workspace (catalog versions)
cd cloudflare-os
node scripts/checkout.ts            # Cloudflare OS into .cloudflare-os, at the checked revision
```

**workerd, as Cloudflare OS ships it** (the frontend included): start Cloudflare OS's own local
server, then check it with the scripted model:

```sh
(cd .cloudflare-os && pnpm run-local)              # http://localhost:8787, sign up in the browser
node scripts/smoke-wrangler-dev.ts                  # one chat turn against it
```

In the browser, add the scripted model under the model settings: provider **Ollama**, API URL the
`scripted model at …` line printed by a runner (or `node src/fake-model-cli.ts`, below), no key.
Prompts are commands: `CALL executeCode {"code":"export default async function(){return 1+1}"}`
runs code in a Dynamic Worker; anything else answers `OK`.

**workerd with the stand-ins**, through wrangler's test harness (Miniflare), which sends the
Worker's subrequests back through Node, where the stand-ins answer the hard-coded hosts:

```sh
node scripts/run-workerd.ts --access --gateway --smoke
```

**CellB:**

```sh
node --experimental-async-context-frame scripts/run-cellb.ts --smoke
```

Flags of both runners: `--access` (users come through the Access proxy), `--gateway`
(`CF_AI_GATEWAY` set; the account's model is the `cloudflare` provider, served through the gateway),
`--smoke` (run one chat turn and stop), `--no-build` (skip Cloudflare OS's builds). Without
`--smoke` they keep serving and print the URL. `pnpm test` runs the stand-ins' tests, and the two
runners end to end when a checkout is present.

## In the browser

`node --experimental-async-context-frame scripts/run-cellb.ts --access` serves Cloudflare OS's
own frontend on CellB at <http://localhost:8787>, through the Access stand-in, as
`alice@example.com`. Add the scripted model to her account over the API, as `src/smoke.ts` does
(`addModel` with provider `ollama`, the printed model URL and no key, then `setPreferredModel` and
`completeOnboarding`). Then a chat turn runs code in a Dynamic Worker:

![Cloudflare OS on CellB: the home page, signed in through the Access stand-in](docs/cellb-home.png)

![A chat turn on CellB: the scripted model runs executeCode, and the code returns 6*7=42](docs/cellb-chat.png)

(CellB after 0.21.1; captured with Playwright, 1280×800.)

## What runs where

| | `pnpm run-local` (wrangler dev) | `run-workerd.ts` (test harness) | `run-cellb.ts` (CellB, Node) |
|---|---|---|---|
| Sign-up, sign-in, models, admin settings | yes | yes | yes |
| A workspace, a chat turn, `executeCode` in a Dynamic Worker | yes | yes | yes, after 0.21.1 (0.21.1 stops at `openWorkspace`, #387) |
| Cloudflare Access (stand-in) | yes, with `.dev.vars` (below) | yes | yes |
| AI Gateway (stand-in) | no: its hosts are fixed in code | yes | yes, after 0.21.1 |
| Frontend (static assets) | yes | no (API only) | served, not checked |
| Gatekeepers (other Workers) | yes | no | no |

## The stand-ins

**Cloudflare Access** (`src/access-stub.ts`). The backend trusts Access through `CF_ACCESS_ISS`,
`CF_ACCESS_AUD` and the `cf-access-jwt-assertion` header, and verifies the JWT against
`${CF_ACCESS_ISS}/cdn-cgi/access/certs`. The stand-in is an issuer (an RS256 key and that JWKS)
and a reverse proxy, WebSockets included, that signs a JWT for the current user. The user is the
`x-local-access-email` header, else the `local_access_email` cookie (`/cdn-cgi/access/login?email=`
sets it), else `alice@example.com`. With `pnpm run-local`, put the variables in
`.cloudflare-os/packages/workshop-backend/.dev.vars` (run-dev-server passes none of them):

```
CF_ACCESS_ISS=http://127.0.0.1:8790
CF_ACCESS_AUD=local-cloudflare-os
```

and run `node scripts/smoke-wrangler-dev.ts --access` (issuer on 8790, proxy on 8788). A client
must send a same-origin `Origin` on the `/api` upgrade, as browsers do: the backend refuses `/api`
behind Access otherwise. The frontend signs in through Access only when built with
`VITE_CF_ACCESS_MODE=true` (otherwise it shows its password form): the runners build it so with
`--access`; for `pnpm run-local`, set it in the environment.

**AI Gateway and Workers AI** (`src/cloudflare-apis-stub.ts`). The backend builds
`https://gateway.ai.cloudflare.com/v1/{account}/{gateway}/{route}` and reads each call's cost from
`https://api.cloudflare.com/client/v4/accounts/{account}/ai-gateway/gateways/{gateway}/logs/{id}`;
the `cloudflare` provider without a gateway calls `…/accounts/{account}/ai/v1/chat/completions`.
The stand-in answers the OpenAI-format routes (`workers-ai/v1`, `compat`) from the scripted model,
adds `cf-aig-log-id`, and answers the log reads with a cost. The hosts are in the code, so it works
where outbound `fetch` can be hooked (`src/outbound.ts`): CellB on Node, and wrangler's test
harness; `wrangler dev` sends Worker subrequests from workerd straight to the network.
Without a gateway at all, models run direct: an **Ollama** model with an API URL (as above) needs
neither Access nor the gateway.

## CellB: what it lacks for Cloudflare OS

`run-cellb.ts` bundles the backend with Wrangler (`wrangler deploy --dry-run`) and loads the bundle
with `loadProject`. In the order the run meets them:

1. **`cloudflare:workers` exports** (#385). Cloudflare OS imports `RpcStub`, `restore` and `tracing`, and
   capnweb looks for `ServiceStub`, `RpcPromise` and `RpcProperty` there. CellB exports none of
   them. `scripts/cellb-shims.ts` adds them to the installed CellB as a probe (`--no-shims` to run
   without).
2. **`ctx.exports.<Class>` as a namespace** (#386) for a class that only a migration declares. On workerd
   every migrated class is one; on CellB only a class with a `durable_objects` binding. Cloudflare
   OS declares no binding, so the runner adds one per migrated class.
3. **Fixed after 0.21.1** (#387): a function or an `RpcTarget` passed over Durable Object RPC
   arrived as itself, not as a stub, so the Overseer's `notifyClosed.dup()` failed at
   `openWorkspace`. Also fixed: CellB's stubs now have workerd's `RpcStub.prototype`, which capnweb
   needs to pass a workspace to the browser, and a Worker Loader trace now names its RPC method,
   which code mode needs to find `run()`'s output.
4. Reported in `unsupported` (#388): the **Browser Run** binding (`browser`, PDF exports), **version
   metadata** (`version_metadata`), and the flags `allow_irrevocable_stub_storage` (persistent stubs,
   `ctx.restore()`) and `global_fetch_strictly_public`.

Found for statewalker/statewalker-root#608.

## Files

| File | What it is |
|---|---|
| `src/fake-model.ts` | the scripted OpenAI-compatible model (statewalker-ai's) |
| `src/access-stub.ts` | the Cloudflare Access issuer and proxy |
| `src/cloudflare-apis-stub.ts` | AI Gateway, its logs, and Workers AI's REST API |
| `src/outbound.ts` | the outbound `fetch` hook; offline by default |
| `src/smoke.ts` | the check: drives the real API (Cap'n Web over `/api`) through one chat turn |
| `src/serve-node.ts` | a handler on `node:http`, WebSocket upgrades included (for CellB) |
| `src/cfos.ts` | the checkout, the backend's local config, the Wrangler bundle |
| `scripts/*` | the runners, the checkout, the CellB shims |
