// The base classes' constructor checks, as JSG gives them (workerd's
// src/tests/entrypoints/construct.js; statewalker/cellb.dev#274).
import { describe, expect, it } from "vitest";
import {
  asExecutionContext,
  DURABLE_OBJECT_STATE,
  DurableObject,
  isDurableObjectState,
  WorkerEntrypoint,
} from "../src/core/durable-object.js";
import { WorkflowEntrypoint } from "../src/project/cloudflare-workers.js";

const message = (fn: () => unknown): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (e) {
    expect(Object.getPrototypeOf(e)).toBe(TypeError.prototype);
    return (e as Error).message;
  }
};
const state = Object.create({ [DURABLE_OBJECT_STATE]: true }) as never;
const context = asExecutionContext({ waitUntil() {}, passThroughOnException() {} });

const classes = [
  { C: WorkerEntrypoint, cpp: "WorkerEntrypoint", type: "Object", ctx: context as never },
  { C: DurableObject, cpp: "DurableObjectBase", type: "DurableObjectState", ctx: state },
  { C: WorkflowEntrypoint, cpp: "WorkflowEntrypoint", type: "ExecutionContext", ctx: context },
] as const;

describe.each(classes)("$cpp", ({ C, cpp, type, ctx }) => {
  const Ctor = C as unknown as new (...a: unknown[]) => Record<string, unknown>;
  it("refuses a call without new before looking at the arguments", () => {
    expect(message(() => (C as unknown as (...a: unknown[]) => unknown)(ctx, {}))).toBe(
      `Failed to construct '${cpp}': Please use the 'new' operator, this object constructor cannot be called as a function.`,
    );
  });
  it("checks ctx, then env", () => {
    expect(message(() => new Ctor())).toBe(
      `Failed to construct '${cpp}': constructor parameter 1 is not of type '${type}'.`,
    );
    expect(message(() => new Ctor(ctx, "env"))).toBe(
      `Failed to construct '${cpp}': constructor parameter 2 is not of type 'Object'.`,
    );
    expect(message(() => new Ctor(ctx, () => {}, 3))).toBeUndefined();
    expect(message(() => new Ctor({}, {}))).toBe(
      type === "Object"
        ? undefined
        : `Failed to construct '${cpp}': constructor parameter 1 is not of type '${type}'.`,
    );
  });
  it("is subclassed, setting ctx and env", () => {
    class Sub extends Ctor {}
    const s = new Sub(ctx, { A: 1 });
    expect(s).toBeInstanceOf(C);
    expect(s.ctx).toBe(ctx);
    expect((s.env as { A: number }).A).toBe(1);
    expect(C.length).toBe(0);
  });
});

it("brands DurableObjectState through its prototype, not a spread copy", () => {
  expect(isDurableObjectState(Object.create(state))).toBe(true);
  expect(isDurableObjectState({ ...(state as object) })).toBe(false);
});
