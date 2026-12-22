import { Attributes } from "../telemetry/otlp.js";
import {
  currentSpanContext,
  fetchResponseAttributes,
  fetchSpanAttributes,
  withSpan,
} from "../telemetry/tracer.js";
import { answerOutcome } from "../ws/server.js";
import {
  FETCH_UNDER,
  type FetchUnder,
  fetchThrough,
  hostRequest,
  type RedirectPolicy,
} from "../ws/workers-fetch.js";
import { cross, crossedError, Fetcher, rpcCall, SERVICE_STUB, STUB } from "./handles.js";
import { type DurableObjectId, idFromName, newUniqueId, validateId } from "./id.js";
import { currentIoContext, type IoContext } from "./io-context.js";
import { BrokenObjectError, type ObjectHost } from "./object-host.js";
import { setRunInObject } from "./persistent-stub.js";
import { resourceType } from "./resource-type.js";
import type { DurableObjectState } from "./state.js";
import { runAsObject } from "./storage.js";

/** What a stub talks to: a local ObjectHost or a remote cell host behind a port. */
export interface ObjectEndpoint {
  fetch(req: Request): Promise<Response>;
  call(method: string, args: unknown[]): Promise<unknown>;
  /** Present only for in-process objects (enables runInDurableObject). */
  local?: ObjectHost;
  /** For a cell not open yet: settles once its store has room; read `local` only after it. */
  ready?: Promise<void>;
}

/**
 * An in-process object. `ready` (for a cell not open yet): a promise its first events await
 * before the host opens the cell's database (its store is making room), or undefined.
 *
 * The factory is one stub's: as workerd binds a stub to the instance its first call reaches, the
 * stub keeps that instance, and once the instance was reset (`ObjectHost.reset`) every call
 * through the stub fails as the reset did (never `remote`); only a new stub reaches the object's
 * next instance. An instance closed for another reason (the runtime's, an open that failed) is
 * replaced by the next one as before.
 */
export function localEndpoint(
  host: () => ObjectHost,
  ready?: () => Promise<void> | undefined,
  enhancedErrors = false,
): () => ObjectEndpoint {
  let bound: ObjectHost | undefined;
  const reach = (): Reached => {
    if (bound?.reset) return { h: bound, broken: true };
    bound = host();
    return { h: bound, broken: false };
  };
  return () => {
    const wait = ready?.();
    if (!wait) return endpointOf(reach());
    return {
      ready: wait,
      get local() {
        return reach().h;
      },
      fetch: async (req) => {
        await wait;
        return endpointOf(reach()).fetch(req);
      },
      call: async (method, args) => {
        // the arguments as they are now, as for an open cell
        const copied = cross(args, undefined, undefined, enhancedErrors);
        await wait;
        return deliverCall(reach(), method, copied);
      },
    };
  };
}

/** The instance a stub's call goes to, and whether the stub is broken already (localEndpoint). */
interface Reached {
  h: ObjectHost;
  broken: boolean;
}

function endpointOf(reached: Reached): ObjectEndpoint {
  const { h } = reached;
  return {
    local: h,
    fetch: (req) => {
      // The caller's span, before the event starts in the object's own async context.
      const parent = currentSpanContext();
      return resetError(
        reached,
        // workerd marks it `remote` when the fetch reached the object: not a broken stub's
        !reached.broken,
        h.deliver(async (obj) => {
          if (typeof obj.fetch !== "function")
            throw failedIn(h, new Error("Handler does not export a fetch() function."));
          let res: Response;
          try {
            // The object's I/O context, which its events run in: a WebSocket end its fetch
            // accepts is the request's own, and the request lasts as long as its session.
            let io: IoContext | undefined;
            const r = await h.traced(
              { type: "fetch", request: req },
              parent,
              async () => {
                io = currentIoContext();
                return responseOf(obj.fetch(h.received(req)));
              },
              (r, root) => answerOutcome(r, root, io),
            );
            res = r;
          } catch (e) {
            // workerd: the stub's fetch() rejects with the object's error, as it crossed.
            throw failedIn(h, e);
          }
          // A WebSocket answer to a request that did not ask for one fails (workerd):
          // the stub rejects with workerd's TypeError and the server end sees an abnormal close.
          const ws = (res as { webSocket?: unknown }).webSocket;
          if (res.status === 101 && ws && req.headers.get("upgrade")?.toLowerCase() !== "websocket")
            throw failedIn(
              h,
              new TypeError(
                'Worker tried to return a WebSocket in a response to a request which did not contain the header "Upgrade: websocket".',
              ),
            );
          return res;
        }),
      );
    },
    call: async (method, args) =>
      deliverCall(reached, method, cross(args, undefined, undefined, h.enhancedErrors)),
  };
}

async function deliverCall(reached: Reached, method: string, copied: unknown[]): Promise<unknown> {
  const { h } = reached;
  const parent = currentSpanContext();
  const r = await resetError(
    reached,
    false,
    h.deliver((obj) => {
      const m = obj[method];
      if (typeof m !== "function")
        throw failedIn(
          h,
          new TypeError(`The RPC receiver does not implement the method "${method}".`),
        );
      return h.traced({ type: "jsrpc", method }, parent, async () => {
        try {
          return await Reflect.apply(m, obj, copied);
        } catch (e) {
          throw thrownBy(h, e);
        }
      });
    }),
  );
  // What the result sends by reference belongs to the callee, as workerd serializes it there.
  return runAsObject(h.state.storage, () => cross(r, undefined, undefined, h.enhancedErrors));
}

/**
 * What a JS RPC caller gets for what the object's method threw: in its Worker's mode, an enhanced
 * one with the object's `durableObjectId` (workerd's callImpl sets it on the error itself).
 */
function thrownBy(h: ObjectHost, e: unknown): unknown {
  return crossedError(e, h.enhancedErrors, { durableObjectId: h.state.id.toString() });
}

/**
 * What the caller gets for anything else that failed in the object: what its fetch() threw,
 * and the TypeErrors over its answer or a method it lacks. workerd raises those in the object
 * too, and tunnels them back as `remote` (worker-entrypoint.c++'s `exceptionToPropagate`,
 * worker-rpc.c++'s `JsRpcTargetBase::call`) without the object's `durableObjectId`, which only
 * a JS RPC method's own rejection gets.
 */
function failedIn(h: ObjectHost, e: unknown): unknown {
  return crossedError(e, h.enhancedErrors);
}

/**
 * An object its own code reset (its blockConcurrencyWhile() callback or its constructor threw,
 * it called ctx.abort()) fails its callers with what broke it, as workerd's does: in the object's
 * mode, marked `durableObjectReset` (and `remote` for a fetch() that reached the object), with no
 * `durableObjectId` (jsg's `maybeAddDurableObjectId` adds none to a `broken.` exception). Every
 * event in flight or queued fails so, and so do later calls through a stub that reached it.
 */
function resetError<T>(reached: Reached, remote: boolean, p: Promise<T>): Promise<T> {
  return p.catch((e) => {
    if (!(e instanceof BrokenObjectError && e.byCode)) throw e;
    throw crossedError(e.cause, reached.h.enhancedErrors, { remote, durableObjectReset: true });
  });
}

/**
 * A Durable Object's fetch() result as workerd takes it (jsg's callback types, jsg/util.c++): a
 * Response, or a promise of one; anything else fails the caller's fetch with a TypeError.
 */
async function responseOf(r: unknown): Promise<Response> {
  if (r instanceof Response) return r;
  if (typeof (r as { then?: unknown } | null)?.then !== "function")
    throw new TypeError("Callback returned incorrect type; expected 'Promise'");
  const v = await r;
  if (v instanceof Response) return v;
  throw new TypeError("Incorrect type for Promise: the Promise did not resolve to 'Response'.");
}

/**
 * A stub's call as workerd traces it in the caller: `durable_object_subrequest`, then the call's
 * own span (`fetch`, or `jsRpcSession` with its `jsRpcCall`).
 */
function tracedFetch(id: DurableObjectId, req: Request, send: () => Promise<Response>) {
  return withSpan(
    "durable_object_subrequest",
    new Attributes().push("objectId", id.toString()),
    () =>
      withSpan("fetch", fetchSpanAttributes(req), send, (res, a) =>
        fetchResponseAttributes(res, a, req),
      ),
  );
}

function tracedCall<T>(id: DurableObjectId, method: string, send: () => Promise<T>) {
  return withSpan(
    "durable_object_subrequest",
    new Attributes().push("objectId", id.toString()),
    () =>
      withSpan("jsRpcSession", new Attributes(), () =>
        withSpan(
          "jsRpcCall",
          new Attributes()
            .push("jsrpc.target_kind", "fetcher")
            .push("jsrpc.operation", "call")
            .push("jsrpc.method", method),
          send,
        ),
      ),
  );
}

/** `namespace.get(id, options)`: workerd's GetDurableObjectOptions (api/actor.h). */
export interface GetDurableObjectOptions {
  locationHint?: string;
  retry?: { maxRetries?: number; timeoutMs?: number };
}

const isIntegerIn = (v: number, min: number, max: number) =>
  v >= min && v <= max && v === Math.floor(v);

/**
 * A stub's retry policy, checked as workerd's toUserDefinedRetryPolicy (api/actor.c++) checks
 * it. Local objects are never retried: the policy is only validated.
 */
function checkRetryOptions(retry: GetDurableObjectOptions["retry"], method: string): void {
  if (retry === undefined) return;
  for (const key of ["maxRetries", "timeoutMs"] as const) {
    const v = (retry as Record<string, unknown>)[key];
    if (v !== undefined && typeof v !== "number")
      throw new TypeError(
        `Failed to execute '${method}' on 'DurableObjectNamespace': parameter 2 has a member 'retry.${key}' that is not of type 'number'.`,
      );
  }
  if (retry.maxRetries !== undefined && !isIntegerIn(retry.maxRetries, 0, 10))
    throw new RangeError("retry.maxRetries must be an integer between 0 and 10");
  if (retry.timeoutMs !== undefined && !isIntegerIn(retry.timeoutMs, 500, 60_000))
    throw new RangeError("retry.timeoutMs must be an integer between 500 and 60000");
}

// workerd's ActorIdFactoryImpl (server/actor-id-impl.c++).
const NO_JURISDICTIONS = "Jurisdiction restrictions are not implemented in workerd.";

export class DurableObjectNamespace {
  readonly #key: string;
  readonly #endpoint: (id: DurableObjectId) => () => ObjectEndpoint;
  readonly #redirects?: RedirectPolicy;

  /** `redirects`: the compatibility flags its stubs' `fetch` follows redirects under. */
  constructor(
    namespaceKey: string,
    endpoint: (id: DurableObjectId) => () => ObjectEndpoint,
    redirects?: RedirectPolicy,
  ) {
    this.#key = namespaceKey;
    this.#endpoint = endpoint;
    this.#redirects = redirects;
  }
  idFromName(name: string): DurableObjectId {
    return idFromName(this.#key, name);
  }
  newUniqueId(opts?: { jurisdiction?: string }): DurableObjectId {
    if (opts?.jurisdiction != null) throw new Error(NO_JURISDICTIONS);
    return newUniqueId(this.#key);
  }
  /** workerd's `jurisdiction()`: none (null, undefined) is this namespace; any other refused. */
  jurisdiction(jurisdiction?: string | null): DurableObjectNamespace {
    if (jurisdiction != null) throw new Error(NO_JURISDICTIONS);
    return new DurableObjectNamespace(this.#key, this.#endpoint, this.#redirects);
  }
  idFromString(hex: string): DurableObjectId {
    return validateId(this.#key, hex);
  }
  /** The key ids of this namespace derive from (see id.ts). */
  get namespaceKey(): string {
    return this.#key;
  }
  get(id: DurableObjectId, opts?: GetDurableObjectOptions): DurableObjectStub {
    checkRetryOptions(opts?.retry, "get");
    return createStub(id, this.#endpoint(id), this.#redirects);
  }
  getByName(name: string, opts?: GetDurableObjectOptions): DurableObjectStub {
    checkRetryOptions(opts?.retry, "getByName");
    const id = this.idFromName(name);
    return createStub(id, this.#endpoint(id), this.#redirects);
  }
}
// Worker code reads it as workerd's `DurableObjectNamespace` (api/actor.h).
resourceType(DurableObjectNamespace, "DurableObjectNamespace");

/**
 * workerd's `DurableObject` stub type (api/actor.h, not `cloudflare:workers`' base class): not
 * constructible, a `Fetcher` (`ServiceStub`) below. A stub inherits from its prototype.
 */
const DurableObjectStubType = Object.values({
  // biome-ignore lint/complexity/useArrowFunction: a constructor, which `new` must reach
  DurableObject: function (): never {
    throw new TypeError("Illegal constructor");
  },
})[0] as unknown as { prototype: object };
Object.setPrototypeOf(DurableObjectStubType.prototype, Fetcher.prototype);
resourceType(DurableObjectStubType, "DurableObject");
Object.defineProperty(DurableObjectStubType.prototype, SERVICE_STUB, { value: true });

/** A stub of one Durable Object: `fetch` and its RPC methods, as `namespace.get(id)` returns it. */
export type DurableObjectStub = {
  readonly id: DurableObjectId;
  readonly name?: string;
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
} & Record<string, any>;

const kEndpoint = Symbol("cellb.endpoint");

/**
 * Test hook (same idea as vitest-pool-workers' runInDurableObject): runs `fn`
 * inside a LOCAL object, through the input/output gates, without cloning `fn`.
 */
export function runInDurableObject<T>(
  stub: DurableObjectStub,
  fn: (instance: any, state: DurableObjectState) => T | Promise<T>,
): Promise<T> {
  const ep = ((stub as any)[kEndpoint] as (() => ObjectEndpoint) | undefined)?.();
  const run = () => {
    const local = ep?.local; // reading it opens the cell
    if (!local)
      throw new TypeError("runInDurableObject needs a stub of an in-process cellb object");
    return local.deliver(fn);
  };
  // A cell not open yet waits for room in its store first, as its calls and fetches do.
  return ep?.ready ? ep.ready.then(run) : run();
}

/** Stub = Proxy: `fetch` → fetch handler, any other property → JS-RPC call (an RpcPromise). */
function createStub(
  id: DurableObjectId,
  endpoint: () => ObjectEndpoint,
  redirects?: RedirectPolicy,
): DurableObjectStub {
  // A `DurableObject` of workerd's: only name and id are own enumerable keys, read-only, as
  // workerd's (Object.keys(stub) is [name, id]), and two stubs of one object are deep-equal.
  const target = Object.create(DurableObjectStubType.prototype) as Record<PropertyKey, unknown>;
  Object.defineProperty(target, "name", { value: id.name, enumerable: true, configurable: true });
  Object.defineProperty(target, "id", { value: id, enumerable: true, configurable: true });
  Object.defineProperty(target, kEndpoint, { value: endpoint });
  Object.defineProperty(target, STUB, { value: true });
  // Its `fetch` under the flags of the code that calls it (`redirects`, its holder's, or loaded
  // code's own: statewalker/cellb.dev#609).
  const fetchUnder: FetchUnder = (policy) => (input, init) => {
    // workerd's wording for a URL it cannot take (api/http.c++, api/global-scope.c++).
    if (!(input instanceof Request)) {
      const href = String(input);
      if (!URL.canParse(href)) return Promise.reject(new TypeError(`Invalid URL: ${href}`));
      const { protocol } = new URL(href);
      if (protocol !== "http:" && protocol !== "https:")
        return Promise.reject(new TypeError(`Fetch API cannot load: ${new URL(href).href}`));
    }
    // workerd's Request: headers of any text (statewalker/cellb.dev#530), the WebSocket
    // upgrade that browsers strip from new Request() (forbidden headers) carried over, and its
    // `cf`. To the object as the host holds it (its own transport, another node's): the bytes,
    // each redirect it answers followed as the request asks (statewalker/cellb.dev#532). The
    // answer as workerd's caller reads it: the reason phrase it was sent with, the request's
    // URL, immutable headers (statewalker/cellb.dev#274).
    return fetchThrough(
      input,
      init,
      (sent) => tracedFetch(id, sent, () => endpoint().fetch(hostRequest(sent))),
      policy,
    );
  };
  Object.defineProperty(target, FETCH_UNDER, { value: fetchUnder });
  Object.defineProperty(target, "fetch", { value: fetchUnder(redirects) });
  // Its prototype is the target's: a `ServiceStub`, by which capnweb passes it on.
  const stub = new Proxy(target, {
    get(t, prop, recv) {
      if (prop in t) return Reflect.get(t, prop, recv);
      if (prop === "then" || typeof prop === "symbol") return undefined;
      return (...args: unknown[]) =>
        rpcCall(() => tracedCall(id, String(prop), () => endpoint().call(String(prop), args)));
    },
  }) as unknown as DurableObjectStub;
  // workerd's `stub.dup()`: a Durable Object stub holds nothing to release, so it is itself.
  Object.defineProperty(target, "dup", { value: () => stub });
  return stub;
}

// A persistent stub's first call runs [restore] in its object this way (persistent-stub.ts).
setRunInObject((stub, fn) => runInDurableObject(stub as DurableObjectStub, fn));
