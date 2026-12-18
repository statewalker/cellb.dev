// What workerd's Workflows engine does beyond the basics of workflow-api: retries with the
// default backoff, durations, timeouts, NonRetryableError, rollbacks (on failure and on
// terminate), `sensitive` output, a step that returns a ReadableStream, `subscribe()`, and an
// instance that survives a restart of the runtime in the middle of its run.
import { WorkflowEntrypoint } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";

const caught = async (f) => {
  try {
    await f();
    return "ok";
  } catch (e) {
    return `${e.name}: ${e.message}`;
  }
};

export class Jobs extends WorkflowEntrypoint {
  async run(event, step) {
    const kind = event.payload.kind;
    if (kind === "backoff") {
      // Only a delay: the backoff is the default one (exponential).
      return step.do("flaky", { retries: { limit: 2, delay: "1 second" } }, async (ctx) => {
        throw new Error(`fail ${ctx.attempt}`);
      });
    }
    if (kind === "linear") {
      return step.do(
        "flaky",
        { retries: { limit: 2, delay: 250, backoff: "linear" } },
        async (ctx) => {
          if (ctx.attempt < 3) throw new Error(`fail ${ctx.attempt}`);
          return { attempt: ctx.attempt, config: ctx.config, step: ctx.step };
        },
      );
    }
    if (kind === "durations") {
      const out = {};
      out.ms = await caught(() => step.sleep("ms", "250 milliseconds"));
      out.number = await caught(() => step.sleep("number", 250));
      out.compact = await caught(() => step.sleep("compact", "250ms"));
      out.second = await caught(() => step.sleep("second", "1 second"));
      out.past = await caught(() => step.sleepUntil("past", new Date(0)));
      out.unit = await caught(() => step.sleep("unit", "1 fortnight"));
      out.timeout = await caught(() =>
        step.do("timeout", { timeout: "1 fortnight" }, async () => 1),
      );
      out.config = await caught(() => step.do("config", { retries: { limit: 1 } }, async () => 1));
      out.unknown = await caught(() => step.do("unknown", { other: 1 }, async () => 1));
      return out;
    }
    if (kind === "timeout") {
      return step.do(
        "slow",
        { retries: { limit: 0, delay: 0 }, timeout: "300 milliseconds" },
        () => new Promise((r) => setTimeout(() => r("late"), 1500)),
      );
    }
    if (kind === "fatal") {
      return step.do("x", async () => {
        throw new NonRetryableError("stop here");
      });
    }
    if (kind === "rollback") {
      // Nothing to undo outside the instance: its events record the order and what each got.
      const undo = async ({ output, stepName, error }) => {
        if (output !== "A" && output !== "B") throw new Error(`${stepName} got ${output}`);
        if (error?.message !== "boom") throw new Error(`${stepName} got ${error?.message}`);
      };
      await step.do("a", async () => "A", { rollback: undo });
      await step.do("b", async () => "B", { rollback: undo });
      await step.do("c", async () => "C");
      throw new Error("boom");
    }
    if (kind === "terminate-rollback") {
      const undo = async () => {};
      await step.do("a", async () => "A", { rollback: undo });
      await step.sleep("nap", "1 hour");
      return "woke";
    }
    if (kind === "sensitive") {
      const secret = await step.do("secret", { sensitive: "output" }, async () => "s3cr3t");
      const open = await step.do("open", async () => "visible");
      return { secret, open };
    }
    if (kind === "stream") {
      const s = await step.do(
        "s",
        async () =>
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode("hello "));
              c.enqueue(new TextEncoder().encode("stream"));
              c.close();
            },
          }),
      );
      return { text: await new Response(s).text() };
    }
    if (kind === "restart") {
      const a = await step.do("a", async () => 1);
      await step.sleep("nap", "2 seconds");
      const b = await step.do("b", async () => a + 1);
      return { a, b };
    }
    return null;
  }
}

// An event as the scenario compares it: without its time and instance id.
const shown = async ({ timestamp, instanceId, output, ...e }) => {
  if (output instanceof ReadableStream) output = `stream: ${await new Response(output).text()}`;
  return output === undefined ? e : { ...e, output };
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const id = url.searchParams.get("id");
    const op = url.pathname.slice(1);
    if (op === "create") {
      const i = await env.JOBS.create({ id, params: { kind: url.searchParams.get("kind") } });
      return Response.json({ id: i.id });
    }
    const i = await env.JOBS.get(id);
    if (op === "status") return Response.json(await i.status());
    if (op === "terminate") {
      await i.terminate({ rollback: url.searchParams.has("rollback") });
      return Response.json({ status: (await i.status()).status });
    }
    if (op === "events") {
      // Every event so far of a finished instance (from `cursor`, of the types in `filter`).
      const options = {};
      if (url.searchParams.has("cursor")) options.cursor = Number(url.searchParams.get("cursor"));
      if (url.searchParams.has("filter")) options.filter = url.searchParams.get("filter").split(",");
      const sub = await i.subscribe(options);
      const events = [];
      for (;;) {
        const next = await Promise.race([
          sub.next(),
          new Promise((r) => setTimeout(() => r("pending"), 2000)),
        ]);
        if (next === "pending") {
          events.push("pending");
          break;
        }
        if (next.done) break;
        events.push(await shown(next.value));
      }
      return Response.json(events);
    }
    if (op === "subscribe-errors") {
      const out = {};
      for (const [k, o] of [
        ["cursor", { cursor: -1 }],
        ["filter", { filter: ["nope"] }],
        ["extra", { other: 1 }],
      ])
        out[k] = await i.subscribe(o).then(
          () => "ok",
          (e) => `${e.name}: ${e.message}`,
        );
      return Response.json(out);
    }
    return new Response("unknown op", { status: 404 });
  },
};
