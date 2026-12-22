# Workflows

A Workflow is a `WorkflowEntrypoint` class whose `run(event, step)` is made of durable steps
(`step.do`, `step.sleep`, `step.sleepUntil`, `step.waitForEvent`), plus a binding to create and
inspect instances. CellB runs workerd's own Workflows engine (`/workerd/workflows.js`, which
`workerd serve --experimental` runs), vendored unchanged, so a Workflow answers on CellB, in Node
and in browsers, as it does on `workerd serve`.

```jsonc
{
  "name": "workflow",
  "main": "index.js",
  "compatibility_date": "2026-08-18",
  "workflows": [
    {
      "binding": "REPORTS",
      "name": "report-builder",
      "class_name": "ReportBuilder"
    }
  ]
}
```

```js
import { WorkflowEntrypoint } from "cloudflare:workers";

export class ReportBuilder extends WorkflowEntrypoint {
  async run(event, step) {
    // A completed step returns its stored result when the Workflow resumes.
    return await step.do("build report", async () => {
      const response = await fetch(event.payload.url);
      if (!response.ok) throw new Error(`source answered ${response.status}`);
      const text = await response.text();
      return { bytes: text.length, lines: text.split("\n").length };
    });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const id = url.searchParams.get("id");

    if (url.pathname === "/create") {
      const instance = await env.REPORTS.create({
        params: { url: url.searchParams.get("url") ?? "https://example.com" },
      });
      return Response.json({ id: instance.id });
    }

    if (url.pathname === "/status" && id) {
      const instance = await env.REPORTS.get(id);
      return Response.json(await instance.status());
    }

    return new Response("Use /create?url=URL or /status?id=ID.", {
      status: 404,
    });
  },
};
```

This is celld's `workflow` example ([conformance/celld-examples/workflow](../../conformance/celld-examples/workflow/index.js)),
copied unchanged and run by the conformance suite on Node and in Chromium.

## What the engine does

Everything workerd's engine does, since it is the same code:

- **Steps** `step.do(name, [config], callback, [{ rollback, rollbackConfig }])`: a completed step
  returns its stored result when `run()` runs again. `config` is `retries` (`limit`, `delay` as a
  duration or a function, `backoff` `constant`, `linear` or `exponential`), `timeout` and
  `sensitive: "output"`. The defaults are 5 retries from 10 s, exponential, and a 10-minute
  timeout; a `retries` without `backoff` is exponential. A step that throws `NonRetryableError`
  (from `cloudflare:workflows`) is not retried. Durations go from `millisecond` to `year`.
- **Waits** `step.sleep`, `step.sleepUntil` and `step.waitForEvent` (events sent before the wait
  are kept until it takes them). A wait of up to 60 s waits in memory; a longer one ends `run()`,
  and the instance's alarm runs it again at its deadline or when the event comes.
- **Rollbacks**: when `run()` fails, or on `terminate({ rollback: true })`, the rollbacks of the
  steps that registered one run, newest first, with retries of their own.
- **Results**: a step may return a `ReadableStream`, stored in rows of 256 KiB and given back as a
  stream; `sensitive` steps show `[REDACTED]` in the instance's events.
- **The instance API**: `create`, `createBatch`, `get`, `deleteBatch`, and on an instance `status`,
  `pause`, `resume`, `terminate`, `restart`, `sendEvent`, `delete` and `subscribe({ cursor,
  filter })`, a feed of the instance's events (steps, attempts with their retry delays, waits,
  rollbacks, the instance's own) that a client resumes from a cursor.
- **Configuration**: wrangler's `limits.steps` (default 10,000) and `default_retention` (default 30
  days). Like `workerd serve`, CellB refuses `script_name` naming another Worker and `schedules`,
  and ignores `concurrency` and `jurisdiction`; it reports refused entries in `unsupported`.

## How CellB hosts it

As `workerd serve` does for a wrangler project (`cli/wrangler.rs`):

- The engine is a service of its own, with its own `env` of `cloudflare:workers` (`WORKFLOWS`,
  each Workflow's settings) and its own compatibility flags
  (`workflows_preserve_non_retryable_error_message` from the compatibility date 2026-05-14).
- Each instance is a Durable Object of the engine's class `Engine`, in a namespace
  `miniflare-workflows-<name>` named by the instance's id, which the engine reaches as
  `workflow:<name>`. Its `ctx.props` names the Workflow and holds a loopback stub of the Worker's
  `WorkflowEntrypoint` class, whose `run(event, step)` the engine calls. The instance's state is
  workerd's records (`meta`, one record per step it reached, its pending events and its history)
  in its cell, with its alarm, so it survives a restart of the runtime.
- The binding is workerd's `cloudflare-internal:workflows-api` over the engine's `WorkflowBinding`
  entrypoint (a `WorkflowImpl`, `[object WrappedBinding]`).
- `ctx.exports.<Class>` of a Workflow's class is a binding of that Workflow, an object of its own
  (`ctx.exports.ReportBuilder !== env.REPORTS`, with the same methods), after the
  `WorkerEntrypoint` classes. A `WorkflowEntrypoint` class no Workflow is declared of has no entry,
  nor does the engine's class.
- Errors cross between the Worker, the binding, the instances and `run()` as across workerd's
  RPC, each side writing them in its own Worker's error serialization. The engine is a Worker of
  its own dated 2026-01-01, so legacy whatever the project says: what an instance or a `step`
  throws keeps its type if it is one of JavaScript's own, any other arrives as an `Error` whose
  message is `<name>: <message>` (a `WorkflowFatalError` reaches `run()` as
  `Error: WorkflowFatalError: …`), and all are marked `remote`, a `step`'s also with the
  instance's `durableObjectId`. What `run()` and a step's callback return or throw is written in
  the project's mode: under `enhanced_error_serialization` (from 2026-04-21) an error `run()`
  throws keeps its own name in the instance's status, and an error a step returns loses its
  stack.
- `WorkflowEntrypoint`'s constructor takes only an ExecutionContext (the `ctx` of a handler or an
  entrypoint, or an object inheriting from one) and an object or a function as `env`, and refuses
  anything else with workerd's TypeError
  (`Failed to construct 'WorkflowEntrypoint': constructor parameter 1 is not of type 'ExecutionContext'.`).

`scripts/vendor-workerd-workflows.mjs` takes the engine from the workerd release cellb records its
conformance with (`vendor/workerd-workflows/PROVENANCE`); `test/p99-workerd-workflows-vendor.test.ts`
checks that the vendored file is that release's, unchanged.

An instance's records are workerd's, not celld's: instances do not move between celld and CellB.

### Upgrading from an earlier CellB

Earlier CellB versions kept a Workflow instance as a celld cell (`__Workflow.<script>:<workflow>/<id>`
with `__wf.*` records); this engine keeps it as workerd's records (`meta`, `s:…`, `e:…`, `l:…`) in
its own Durable Object, and does not read the old ones. Before upgrading, let running or sleeping
instances finish, or terminate them; an instance left unfinished is not continued. To roll back,
return to the previous `@statewalker/cellb` release: its engine still reads the old cells, but not
instances started by this one.

## How it is checked

Against the real `workerd serve` (`conformance/golden-workerd-serve/`), on Node and in Chromium:

- `workflow`: celld's example;
- `workflow-api`: replayed steps, sleeps, events sent before and after the wait, retries, errors,
  pause, resume, terminate and deletes, and what `WorkflowEntrypoint`'s constructor refuses;
- `workflow-engine`: retries with the default and a linear backoff, durations and invalid configs,
  a step timeout, `NonRetryableError`, rollbacks on failure and on terminate, `sensitive`, a stream
  result, and `subscribe()` with a cursor and a filter;
- `workflow-restart`: the runtime stops while an instance sleeps and starts again on the same
  storage; the instance completes, and the step it had completed does not run again;
- `error-serialization-workflows` and `-enhanced`: errors a step returns and throws, and the one
  `run()` throws, without and with `enhanced_error_serialization`.
- `workflow-exports`: `ctx.exports` of a project with a declared Workflow, a `WorkflowEntrypoint`
  class no Workflow is declared of, and KV, D1, Queues and cron (whose services' classes are not
  there), and instances created through `ctx.exports.<Class>`.
