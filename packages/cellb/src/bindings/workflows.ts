// @ts-expect-error — vendored JS (scripts/vendor-workerd-workflows.mjs)

import { workflowsEngine } from "../../vendor/workerd-workflows/workflows.js";
import { DurableObject, RpcTarget, WorkerEntrypoint } from "../core/durable-object.js";
import { stubWithModes } from "../core/rpc-stub.js";
import { WrappedBinding } from "../miniflare-compat/shims/workerd-internal.js";
import type { SyncSqlDriver } from "../ports.js";
import { deserialize } from "../v8/serialize.js";

/**
 * Workflows as workerd runs them: workerd's own engine (`/workerd/workflows.js`, vendored
 * unchanged from the release cellb records its conformance with) on a cellb host, wired as
 * `workerd serve` wires a wrangler project's `workflows` (cli/wrangler.rs):
 *
 * - the engine is a service of its own, `<script>-workflows`: its module gets the `env` of its
 *   own `cloudflare:workers` (`WORKFLOWS`, each Workflow's settings) and its own compatibility
 *   flags;
 * - each Workflow's instances are objects of the engine's class `Engine`, in a namespace
 *   `miniflare-workflows-<name>` the engine reaches as `workflow:<name>`; each object's
 *   `ctx.props` names the Workflow and holds a loopback stub of the app's `WorkflowEntrypoint`
 *   class (`workflowClass`), whose `run(event, step)` the engine calls over RPC;
 * - a `workflows` binding is workerd's `cloudflare-internal:workflows-api` over the engine's
 *   `WorkflowBinding` entrypoint, with props `{ workflow: <name> }`.
 *
 * An instance's state is workerd's (records `meta`, `s:<type>:<n>:<name>`, `l:<id>`…, V8-
 * serialized, plus the `chunks` table of stream results) in its object's cell, with its alarm.
 */

/** A wrangler `workflows` entry. */
export interface WorkflowConfig {
  binding: string;
  name: string;
  class_name: string;
  script_name?: string;
  limits?: { steps?: number };
  default_retention?: { success_retention?: unknown; error_retention?: unknown };
  schedules?: unknown;
}

const PRESERVE = "workflows_preserve_non_retryable_error_message";

/** The engine's compatibility flags, as `workerd serve` gives its Workflows Worker. */
export function engineFlags(compatibilityDate = "", flags: readonly string[] = []): string[] {
  const preserve =
    flags.includes(PRESERVE) ||
    (compatibilityDate >= "2026-05-14" &&
      !flags.includes("workflows_replace_non_retryable_error_message"));
  return preserve ? [PRESERVE] : [];
}

/**
 * Why `workerd serve` refuses a `workflows` entry, or undefined. `script` is the Worker's name as
 * `workerd serve` serves it (its `name`, else "main"), which a `script_name` may give.
 */
export function refusal(w: WorkflowConfig, script: string): string | undefined {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,63}$/.test(w.name))
    return `workflows: "${w.name}": Workflow names must be 1-64 characters long, start with a letter, number, or underscore, and may only contain letters, numbers, underscores, or hyphens.`;
  if (w.script_name !== undefined && w.script_name !== script)
    return `workflows: "${w.name}": script_name is not supported`;
  if (w.schedules !== undefined) return `workflows: "${w.name}": schedules is not supported`;
  return undefined;
}

/** What `workerd serve` compares of two `workflows` entries of one name (wrangler.rs). */
const settingsOf = (w: WorkflowConfig): string =>
  JSON.stringify([
    w.class_name,
    w.limits?.steps ?? null,
    w.default_retention?.success_retention ?? null,
    w.default_retention?.error_retention ?? null,
  ]);

/**
 * The entries of `workflows` `workerd serve` keeps, and why it refuses the others: it reads the
 * entries of one name as one Workflow (another binding of it), refusing two different ones
 * (wrangler.rs), and its configuration refuses a second Workflow of one class (config.rs's
 * `collect_workflow_configs`), naming the served Worker (`served`: its `name`, else "main").
 */
export function workflowConflicts(
  workflows: readonly WorkflowConfig[],
  served: string,
): { kept: WorkflowConfig[]; refused: string[] } {
  const byName = new Map<string, string>();
  const classes = new Set<string>();
  const refused: string[] = [];
  const kept = workflows.filter((w) => {
    const settings = settingsOf(w);
    const known = byName.get(w.name);
    if (known !== undefined) {
      if (known === settings) return true;
      refused.push(`workflows: "${w.name}" has two different settings`);
      return false;
    }
    if (classes.has(w.class_name)) {
      refused.push(
        `Worker service "${served}" configures multiple Workflows for class "${w.class_name}".`,
      );
      return false;
    }
    byName.set(w.name, settings);
    classes.add(w.class_name);
    return true;
  });
  return { kept, refused };
}

// ---- Errors across RPC ------------------------------------------------------------------
// Each of the engine's boundaries is an RPC in workerd (the Worker and the engine's binding, the
// binding and an instance, an instance and the Workflow's `run()`, its steps and their
// callbacks), and each side writes what crosses in its own Worker's error serialization: the
// engine is a bundled Worker dated 2026-01-01, so legacy whatever the project's flags; the
// Workflow's `run()` and its step callbacks write theirs in the project's
// (`enhanced_error_serialization`). An error the engine throws keeps its type only if it is one
// of JavaScript's own; any other becomes an `Error` whose message is `<name>: <message>`: a
// `WorkflowFatalError` reaches the Workflow as `Error: WorkflowFatalError: …`, and the engine
// recognises a `NonRetryableError` by its name or its message. cellb keeps errors as they are
// within one realm, so the boundaries do it here.

const OWN_TYPES = new Set([
  "Error",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
  "AggregateError",
]);

/** `e` as it arrives on the far side of an RPC that throws it. */
export function acrossRpc(e: unknown): unknown {
  if (typeof e !== "object" || e === null || typeof DOMException === "undefined") return e;
  if (e instanceof DOMException || Object.prototype.toString.call(e) !== "[object Error]") return e;
  const { name, message } = e as Error;
  if (typeof name !== "string" || OWN_TYPES.has(name)) return e;
  return new Error(`${name}: ${message}`);
}

const thrownAcross = (e: unknown): never => {
  throw acrossRpc(e);
};

/** Calls `fn`, its rejection (or throw) as across an RPC. */
function call<T>(fn: () => T): Promise<Awaited<T>> {
  try {
    return Promise.resolve(fn()).catch(thrownAcross) as Promise<Awaited<T>>;
  } catch (e) {
    return Promise.reject(acrossRpc(e));
  }
}

/** A stub whose method calls fail as across an RPC. */
function tunneled<T extends object>(stub: T): T {
  return new Proxy(stub, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof v !== "function" || typeof prop === "symbol" || prop === "dup") return v;
      return (...args: unknown[]) => call(() => v.apply(target, args));
    },
  });
}

/**
 * The engine's `step`, as the Workflow's `run()` holds it: a stub from the Workflow (`enhanced`
 * writes the arguments; the callbacks it passes are stubs of its own, whose results and errors
 * it writes) to the engine's instance, whose legacy mode writes the results and what its methods
 * throw. Those errors carry the instance's `durableObjectId` in either mode, as workerd marks the
 * errors of every RpcTarget a Durable Object sent (worker-rpc.c++, `JsRpcTargetBase`).
 */
function stepAcross(
  step: Record<string, (...a: unknown[]) => unknown>,
  enhanced: boolean,
  durableObjectId: string | undefined,
): unknown {
  const target = new (class Step extends RpcTarget {
    do(...args: unknown[]) {
      return step.do(...args);
    }
    sleep(name: unknown, duration: unknown) {
      return step.sleep(name, duration);
    }
    sleepUntil(name: unknown, timestamp: unknown) {
      return step.sleepUntil(name, timestamp);
    }
    waitForEvent(name: unknown, options: unknown) {
      return step.waitForEvent(name, options);
    }
  })();
  return stubWithModes(target, { args: enhanced, results: false }, durableObjectId);
}

/**
 * `ctx.props.workflowClass`: the Workflow's entrypoint, as the engine calls it. `stub` is the
 * class's stub with the engine writing the arguments (legacy) and the Workflow its results and
 * what `run()` throws (`enhancedErrors`); `objectId` names the instance's object, whose id
 * marks the errors its `step` throws.
 */
export function workflowClassAcross(
  stub: { run(event: unknown, step: unknown): unknown },
  opts: { enhancedErrors?: boolean; objectId?: (instanceId: string) => string | undefined } = {},
) {
  const enhanced = !!opts.enhancedErrors;
  return {
    run: (event: { instanceId?: unknown }, step: Record<string, (...a: unknown[]) => unknown>) => {
      const id =
        typeof event?.instanceId === "string" ? opts.objectId?.(event.instanceId) : undefined;
      return stub.run(event, stepAcross(step, enhanced, id));
    },
  };
}

/** A Workflow's instances, as the engine's binding reaches them (`workflow:<name>`). */
export function namespaceAcross(ns: Record<string, any>): unknown {
  return new Proxy(ns, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (prop === "get" || prop === "getByName")
        return (...args: unknown[]) => tunneled(v.apply(target, args));
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** Runs `fn` with `Cloudflare.compatibilityFlags` holding only `flags`. */
function withFlags<T>(flags: string[], fn: () => T): T {
  const g = globalThis as { Cloudflare?: Record<string, unknown> };
  const had = Object.hasOwn(g, "Cloudflare");
  const before = g.Cloudflare;
  g.Cloudflare = {
    ...before,
    compatibilityFlags: Object.fromEntries(flags.map((f) => [f, true])),
  };
  try {
    return fn();
  } finally {
    if (had) g.Cloudflare = before;
    else delete g.Cloudflare;
  }
}

interface Engine {
  Engine: new (ctx: unknown, env: unknown) => unknown;
  WorkflowBinding: new (ctx: unknown, env: unknown) => unknown;
}

/**
 * The engine for a project's `workflows`. The host registers `Engine` as each Workflow's
 * namespace (`namespaceClass(name)`, with `env` and `props(name)`), puts that namespace in `env`
 * as `workflow:<name>`, and binds each Workflow's `binding` to `binding(fetcher)`, where
 * `fetcher` is a stub of `WorkflowBinding` with props `{ workflow: <name> }`.
 */
export function workerdWorkflows(opts: {
  workflows: WorkflowConfig[];
  compatibilityDate?: string;
  compatibilityFlags?: readonly string[];
}) {
  const settings: Record<string, { steps?: number; retention?: unknown }> = {};
  for (const w of opts.workflows) {
    const s: { steps?: number; retention?: unknown } = {};
    if (w.limits?.steps !== undefined) s.steps = w.limits.steps;
    if (w.default_retention)
      s.retention = {
        success: w.default_retention.success_retention ?? null,
        error: w.default_retention.error_retention ?? null,
      };
    settings[w.name] = s;
  }
  // As a JSON binding: parsed afresh, so the engine cannot change the configuration.
  const env: Record<string, unknown> = { WORKFLOWS: JSON.parse(JSON.stringify(settings)) };
  const engine = withFlags(engineFlags(opts.compatibilityDate, opts.compatibilityFlags), () =>
    workflowsEngine({ DurableObject, RpcTarget, WorkerEntrypoint, env }),
  ) as Engine;
  return {
    Engine: engine.Engine,
    WorkflowBinding: engine.WorkflowBinding,
    /** The engine service's `env`: `WORKFLOWS`, and `workflow:<name>` once the host adds them. */
    env,
    /** The class (and storage) name of a Workflow's instances. */
    namespaceClass: (name: string) => `miniflare-workflows-${name}`,
    /** The key of a Workflow's instances in the engine's `env`. */
    namespaceBinding: (name: string) => `workflow:${name}`,
    /** `ctx.props` of a Workflow's instances. */
    props: (w: WorkflowConfig, workflowClass: unknown) => ({
      workflowClass,
      workflowClassName: w.class_name,
      workflowName: w.name,
    }),
    binding: (fetcher: WorkflowFetcher) => new WorkflowImpl(tunneled(fetcher)),
    namespaceAcross,
    workflowClassAcross,
  };
}

/** The engine's `WorkflowBinding`, as a stub (cloudflare-internal:workflows-api's `fetcher`). */
export interface WorkflowFetcher {
  getInstance(id: string): Promise<{ id: string }>;
  deleteInstance(id: string): Promise<void>;
  create(options?: unknown): Promise<{ id: string }>;
  createBatch(options: unknown): Promise<unknown>;
  deleteBatch(options: { instances: string[] }): Promise<unknown>;
  pause(id: string): Promise<void>;
  resume(id: string): Promise<void>;
  terminate(id: string, options?: unknown): Promise<void>;
  restart(id: string, options?: unknown): Promise<void>;
  status(id: string): Promise<unknown>;
  sendEvent(id: string, event: { type: string; payload: unknown }): Promise<void>;
  subscribe(id: string, options?: unknown): Promise<unknown>;
}

// workerd's src/cloudflare/internal/workflows-api.ts (Apache-2.0), the binding a Worker sees.

/** A Workflow instance (workflows-api.ts `InstanceImpl`). */
export class InstanceImpl {
  readonly #fetcher: WorkflowFetcher;
  readonly id: string;
  constructor(id: string, fetcher: WorkflowFetcher) {
    this.id = id;
    this.#fetcher = fetcher;
  }
  async pause(): Promise<void> {
    await this.#fetcher.pause(this.id);
  }
  async resume(): Promise<void> {
    await this.#fetcher.resume(this.id);
  }
  async terminate(options?: unknown): Promise<void> {
    await this.#fetcher.terminate(this.id, options);
  }
  async restart(options?: unknown): Promise<void> {
    await this.#fetcher.restart(this.id, options);
  }
  async delete(): Promise<void> {
    await this.#fetcher.deleteInstance(this.id);
  }
  async status(): Promise<unknown> {
    return await this.#fetcher.status(this.id);
  }
  async sendEvent({ type, payload }: { type: string; payload: unknown }): Promise<void> {
    await this.#fetcher.sendEvent(this.id, { type, payload });
  }
  async subscribe(options?: unknown): Promise<unknown> {
    return await this.#fetcher.subscribe(this.id, options);
  }
}

/** A `workflows` binding (workflows-api.ts `WorkflowImpl`). */
export class WorkflowImpl extends WrappedBinding {
  readonly #fetcher: WorkflowFetcher;
  constructor(fetcher: WorkflowFetcher) {
    super(fetcher);
    this.#fetcher = fetcher;
  }
  async get(id: string): Promise<InstanceImpl> {
    const result = await this.#fetcher.getInstance(id);
    return new InstanceImpl(result.id, this.#fetcher);
  }
  async create(options?: unknown): Promise<InstanceImpl> {
    const result = await this.#fetcher.create(options);
    return new InstanceImpl(result.id, this.#fetcher);
  }
  async createBatch(options: unknown): Promise<unknown> {
    if (Array.isArray(options)) {
      const results = (await this.#fetcher.createBatch(options)) as { id: string }[];
      return results.map((r) => new InstanceImpl(r.id, this.#fetcher));
    }
    const result = (await this.#fetcher.createBatch(options)) as {
      created: { id: string }[];
      errors: unknown;
    };
    return {
      created: result.created.map(({ id }) => new InstanceImpl(id, this.#fetcher)),
      errors: result.errors,
    };
  }
  async deleteBatch(instanceIds: string[]): Promise<unknown> {
    return await this.#fetcher.deleteBatch({ instances: instanceIds });
  }
}
// Named explicitly: a host that bundles CellB with a minifier (a site's Vite build) renames
// classes, and Worker code reads `constructor.name` (test/p274-minified-names).
Object.defineProperty(InstanceImpl, "name", { value: "InstanceImpl" });
Object.defineProperty(WorkflowImpl, "name", { value: "WorkflowImpl" });

/** The id of the instance whose database `db` is, as the engine's history names it. */
export function instanceIdIn(db: SyncSqlDriver): string | undefined {
  const kv = db.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_cf_KV'", []);
  if (!kv.rows.length) return undefined;
  for (const [value] of db.exec(
    "SELECT value FROM _cf_KV WHERE key >= 'l:' AND key < 'l;' LIMIT 1",
    [],
  ).rows) {
    const { instanceId } = deserialize(new Uint8Array(value as ArrayBuffer)) as {
      instanceId?: unknown;
    };
    if (typeof instanceId === "string") return instanceId;
  }
  return undefined;
}
