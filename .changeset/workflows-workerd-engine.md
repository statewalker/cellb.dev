---
"@statewalker/cellb": minor
---

Workflows run workerd's own engine (`/workerd/workflows.js` from workerd 1.20261207.1, vendored unchanged) in place of celld's, wired as `workerd serve` wires a wrangler project's `workflows`, and answer as `workerd serve` does: retries with workerd's default backoff, durations, rollbacks, `sensitive` outputs, stream results, `subscribe()`, `limits.steps` and `default_retention`. Worker code can import `NonRetryableError` from `cloudflare:workflows`. An instance's state is now workerd's records: instances started by an earlier cellb, or by celld, are not continued, and instances no longer move between celld and cellb. A Durable Object namespace can give its objects a `ctx.props` and an `env` of their own, and `ctx.abort(reason)` fails the calling event with an `Error` whose message is the reason.
