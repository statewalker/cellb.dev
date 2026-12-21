// Errors through a Workflow, in the mode the project's compatibility settings choose
// (enhanced_error_serialization, or V8's own error encoding): a step's result and a step's thrown
// error as run() gets them, and the error run() throws as the instance's status reports it.
// workerd's engine is a service of its own, dated 2026-01-01 (V8's encoding) whatever the
// project's settings: only the errors the project's own code throws to it follow the project's
// mode. error-serialization-workflows{,-enhanced} share this file; only their wrangler.jsonc
// differs.
import { WorkflowEntrypoint } from "cloudflare:workers";

class MyError extends Error {
  constructor(message) {
    super(message);
    this.name = "MyError"; // an own, enumerable name
  }
}

/** Every error is made here, so a stack that still names `atOrigin` is the step's. */
function atOrigin(kind) {
  if (kind === "type") return Object.assign(new TypeError("type"), { code: 1 });
  return Object.assign(new MyError("custom"), { code: 2 });
}

/** What arrived, field by field (JSON). */
function describe(e) {
  if (e === null || typeof e !== "object") return { value: e === undefined ? "undefined" : e };
  const stack = typeof e.stack === "string" ? e.stack : undefined;
  return {
    proto: Object.getPrototypeOf(e)?.constructor?.name ?? null,
    isError: e instanceof Error,
    name: e.name,
    message: e.message,
    own: Object.getOwnPropertyNames(e)
      .filter((k) => k !== "stack")
      .sort(),
    code: e.code ?? null,
    stack:
      stack === undefined
        ? null
        : { first: stack.split("\n")[0], origin: stack.includes("atOrigin") },
  };
}

const KINDS = ["custom", "type"];

export class Flow extends WorkflowEntrypoint {
  async run(event, step) {
    const { kind } = event.payload;
    if (kind !== "steps") throw atOrigin(kind);
    const out = {};
    for (const k of KINDS) {
      out[`result-${k}`] = describe(await step.do(`result ${k}`, async () => atOrigin(k)));
      try {
        await step.do(`throws ${k}`, { retries: { limit: 0, delay: 0 } }, async () => {
          throw atOrigin(k);
        });
        out[`thrown-${k}`] = "resolved";
      } catch (e) {
        out[`thrown-${k}`] = describe(e);
      }
    }
    return out;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const id = url.searchParams.get("id");
    if (url.pathname === "/create") {
      await env.FLOW.create({ id, params: { kind: url.searchParams.get("kind") } });
      return Response.json({ id });
    }
    const s = await (await env.FLOW.get(id)).status();
    return Response.json({ status: s.status, output: s.output ?? null, error: s.error ?? null });
  },
};
