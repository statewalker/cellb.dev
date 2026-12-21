# Cron Triggers

`triggers.crons` in the wrangler file runs the Worker's `scheduled(controller, env, ctx)` handler
on a schedule. Expressions use celld's dialect, which is Cloudflare's: five fields (minute, hour,
day of month, month, day of week) in UTC with one-minute resolution, including the `L`, `W` and `#`
forms and month and weekday names.

```jsonc
{
  "name": "cron",
  "main": "index.js",
  "compatibility_date": "2026-01-01",
  "triggers": { "crons": ["* * * * *"] }
}
```

```js
export default {
  async fetch(request, env) {
    return new Response("The cron runs once a minute.\n");
  },
  async scheduled(controller, env, ctx) {
    console.log("cron", controller.scheduledTime);
  },
};
```

This is celld's `cron` example ([conformance/celld-examples/cron](../../conformance/celld-examples/cron/index.js)), copied
unchanged and run by the conformance suite on Node and in Chromium. The test waits for a real
minute boundary.

## Each runtime instance runs the triggers itself

The runtime instance that loads the project schedules its triggers, as celld does on a node:

- One invocation runs at a time, and its `waitUntil()` work finishes before the next one starts.
- A handler that throws is retried after 4 s, with the delay doubling each time, until it has failed
  six times, `controller.noRetry()` is called, or the next occurrence is due. `scheduledTime` is
  the time of the occurrence, not of the retry.
- The last occurrence that fired is kept in the runtime instance's SQLite. After downtime, only the latest
  missed occurrence runs.

## In workerd's storage format

In workerd's format (new data's) the triggers run on workerd's own cron service: its `cron.js` (vendored
unchanged in `vendor/workerd-services/`, as KV's and Queues') on CellB's Durable Objects. Each
Worker's schedule is a `Schedule` object (`idFromName(<Worker name>)`) in the data directory's
`cron/Schedule/` (OPFS: the pool's), which keeps `name`, `at` (the next occurrence), `owed` (what
a retry runs) and `fired`, its alarm the next occurrence or retry, in that namespace's
`metadata.sqlite`: the files `workerd serve --data-dir` keeps, byte for byte, and each runtime
continues the other's schedule (`test/p08j-workerd-serve-data-dir.test.ts`). Its rules are
workerd's:

- A handler that throws is retried 2 s after the failed attempt, the delay doubling, at most six
  times; a retry and the next occurrence compete for one alarm.
- After downtime, the schedule's alarm is past: the occurrence it was planned for runs at start,
  once, then the next one is planned.

The state CellB kept before, `__cellb_cron.sqlite`, moves in on the first start: its last fired
occurrence is the schedule's `fired`, an occurrence missed since then runs once at start, and the
file goes (`test/p07d-cron-workerd.test.ts`, `e2e-browser/cell-move.spec.ts`). In celld's format
the triggers run as above.

## What breaks

- **A trigger fires once per runtime instance that loads the project.** Nothing coordinates triggers between
  runtime instances: with `startProjectShards`, every shard worker builds the project and runs its
  triggers, so with four shards a trigger fires four times.
- **In a browser, triggers run only while a page runs the project.** Without a page there is no
  worker, so nothing is scheduled.
- **`triggers.crons` without a `scheduled()` handler** is reported in `unsupported`.
- **Expressions celld refuses are refused too**: a descending range, a list containing `*`, or a
  step wider than its field.
