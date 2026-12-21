// WorkflowEntrypoint's constructor checks, ported from workerd's src/tests/entrypoints/construct.js
// (v1.20261217.1: `argumentTypes`, `ctxTypes`) for the class whose `ctx` must be an
// ExecutionContext (statewalker/cellb.dev#514).
import { describe, expect, it } from "vitest";
import { createCellRuntime } from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";
import { WorkflowEntrypoint } from "../src/project/cloudflare-workers.js";

const wrongType = (n: number, type: string) =>
  `Failed to construct 'WorkflowEntrypoint': constructor parameter ${n} is not of type '${type}'.`;
const C = WorkflowEntrypoint as unknown as new (...args: unknown[]) => object;
const throwsTypeError = (fn: () => unknown, message: string) =>
  expect(fn).toThrow(new TypeError(message));

/** A fetch handler's `ctx`, as the runtime gives it. */
async function handlerCtx(): Promise<object> {
  let ctx: object | undefined;
  const rt = createCellRuntime({
    worker: {
      default: {
        fetch(_req: Request, _env: unknown, c: object) {
          ctx = c;
          return new Response("ok");
        },
      },
    },
    durableObjects: {},
    openSql: nodeSqliteOpener(),
  });
  await rt.fetch(new Request("http://x/"));
  await rt.close();
  return ctx as object;
}

describe("P99 WorkflowEntrypoint takes an ExecutionContext and an object, as workerd's", () => {
  it('construct.js: "argumentTypes": ctx is checked first, then env, an object or a function', async () => {
    const ctx = await handlerCtx();
    const ctxMessage = wrongType(1, "ExecutionContext");
    const envMessage = wrongType(2, "Object");
    throwsTypeError(() => new C(), ctxMessage);
    throwsTypeError(() => new C(undefined, {}), ctxMessage);
    throwsTypeError(() => new C(null, {}), ctxMessage);
    throwsTypeError(() => new C(1, undefined), ctxMessage);
    throwsTypeError(() => new C(ctx), envMessage);
    throwsTypeError(() => new C(ctx, null), envMessage);
    throwsTypeError(() => new C(ctx, 1), envMessage);
    throwsTypeError(() => new C(ctx, "env"), envMessage);
    expect(new C(ctx, () => {})).toBeTruthy();
    expect(new C(ctx, {}, 3, 4)).toBeTruthy();
  });

  it('construct.js: "ctxTypes": an ordinary object is no ExecutionContext; one inheriting from ctx is', async () => {
    const ctx = await handlerCtx();
    const message = wrongType(1, "ExecutionContext");
    throwsTypeError(() => new C({}, {}), message);
    throwsTypeError(() => new C({ __proto__: null }, {}), message);
    throwsTypeError(() => new C({ ...ctx }, {}), message);
    const made = new C(ctx, {}) as { ctx: unknown; env: unknown };
    expect(made.ctx).toBe(ctx);
    expect(new C(Object.create(ctx), {})).toBeTruthy();
  });
});
