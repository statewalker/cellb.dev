import { Attributes } from "../telemetry/otlp.js";
import {
  currentSpanContext,
  fetchResponseAttributes,
  fetchSpanAttributes,
  withSpan,
} from "../telemetry/tracer.js";
import { carryWebSocketHeaders } from "../ws/upgrade.js";
import { cross, getStubPrototype, rpcCall, STUB } from "./handles.js";
import { type DurableObjectId, idFromName, newUniqueId, validateId } from "./id.js";
import { closingWith, type ObjectHost } from "./object-host.js";
import { setRunInObject } from "./persistent-stub.js";
import type { DurableObjectState } from "./state.js";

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
 */
export function localEndpoint(
  host: () => ObjectHost,
  ready?: () => Promise<void> | undefined,
): () => ObjectEndpoint {
  return () => {
    const wait = ready?.();
    if (!wait) return endpointOf(host());
    return {
      ready: wait,
      get local() {
        return host();
      },
      fetch: async (req) => {
        await wait;
        return endpointOf(host()).fetch(req);
      },
      call: async (method, args) => {
        const copied = cross(args); // the arguments as they are now, as for an open cell
        await wait;
        return deliverCall(host(), method, copied);
      },
    };
  };
}

function endpointOf(h: ObjectHost): ObjectEndpoint {
  return {
    local: h,
    fetch: (req) => {
      // The caller's span, before the event starts in the object's own async context.
      const parent = currentSpanContext();
      return h.deliver(async (obj) => {
        if (typeof obj.fetch !== "function")
          throw new Error("Handler does not export a fetch() function.");
        let res: Response;
        try {
          const r = await h.traced(
            { type: "fetch", request: req },
            parent,
            async () => {
              const r = await obj.fetch(closingWith(req, h.closing));
              return r instanceof Response ? r : new Response(String(r)); // a non-Response is sent as text (celld)
            },
            (r, root) => root.push("http.response.status_code", r.status),
          );
          res = r;
        } catch (e) {
          // celld: the stub's fetch() rejects with "rejected: <name>: <message> [at …]".
          const err = e as Error;
          throw new Error(`rejected: ${err?.name ?? "Error"}: ${err?.message ?? String(e)}`, {
            cause: e,
          });
        }
        // A WebSocket answer to a request that did not ask for one fails: the stub rejects with
        // workerd's TypeError (celld's is an Error), and the server end sees an abnormal close.
        const ws = (res as { webSocket?: unknown }).webSocket;
        if (res.status === 101 && ws && req.headers.get("upgrade")?.toLowerCase() !== "websocket")
          throw new TypeError(
            'Worker tried to return a WebSocket in a response to a request which did not contain the header "Upgrade: websocket".',
          );
        return res;
      });
    },
    call: async (method, args) => deliverCall(h, method, cross(args)),
  };
}

async function deliverCall(h: ObjectHost, method: string, copied: unknown[]): Promise<unknown> {
  const parent = currentSpanContext();
  const r = await h.deliver((obj) => {
    const m = obj[method];
    if (typeof m !== "function") throw new TypeError(`${method} is not a function`); // celld's wording
    return h.traced({ type: "jsrpc", method }, parent, async () => Reflect.apply(m, obj, copied));
  });
  return cross(r);
}

/**
 * A stub's call as workerd traces it in the caller: `durable_object_subrequest`, then the call's
 * own span (`fetch`, or `jsRpcSession` with its `jsRpcCall`).
 */
function tracedFetch(id: DurableObjectId, req: Request, send: () => Promise<Response>) {
  return withSpan(
    "durable_object_subrequest",
    new Attributes().push("objectId", id.toString()),
    () => withSpan("fetch", fetchSpanAttributes(req), send, fetchResponseAttributes),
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

export class DurableObjectNamespace {
  readonly #key: string;
  readonly #endpoint: (id: DurableObjectId) => () => ObjectEndpoint;

  constructor(namespaceKey: string, endpoint: (id: DurableObjectId) => () => ObjectEndpoint) {
    this.#key = namespaceKey;
    this.#endpoint = endpoint;
  }
  idFromName(name: string): DurableObjectId {
    return idFromName(this.#key, name);
  }
  newUniqueId(opts?: { jurisdiction?: string }): DurableObjectId {
    if (opts?.jurisdiction != null)
      throw new Error("Jurisdiction restrictions are not implemented");
    return newUniqueId(this.#key);
  }
  idFromString(hex: string): DurableObjectId {
    return validateId(this.#key, hex);
  }
  /** The key ids of this namespace derive from (see id.ts). */
  get namespaceKey(): string {
    return this.#key;
  }
  get(id: DurableObjectId): DurableObjectStub {
    return createStub(id, this.#endpoint(id));
  }
  getByName(name: string): DurableObjectStub {
    return this.get(this.idFromName(name));
  }
}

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
function createStub(id: DurableObjectId, endpoint: () => ObjectEndpoint): DurableObjectStub {
  const target = { id, name: id.name };
  // Only id and name are own enumerable keys, as in workerd and celld: Object.keys(stub) is
  // [id, name], and two stubs of one object are deep-equal.
  Object.defineProperty(target, kEndpoint, { value: endpoint });
  Object.defineProperty(target, STUB, { value: true });
  Object.defineProperty(target, "fetch", {
    value(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const req = new Request(input as any, init);
      // Cloudflare's `cf` request property (RequestInit.cf or Request#cf) is not part of
      // the Fetch standard: re-attach it so objects can read `request.cf`.
      const cf = (init as { cf?: unknown } | undefined)?.cf ?? (input as { cf?: unknown }).cf;
      if (cf !== undefined) Object.defineProperty(req, "cf", { value: cf, enumerable: true });
      // Keep a WebSocket upgrade that browsers strip from new Request() (forbidden headers).
      const source = init?.headers
        ? new Headers(init.headers)
        : input instanceof Request
          ? input.headers
          : undefined;
      const sent = source ? carryWebSocketHeaders(source, req) : req;
      return tracedFetch(id, sent, () => endpoint().fetch(sent));
    },
  });
  const stub = new Proxy(target, {
    // workerd's RpcStub.prototype, by which capnweb passes the stub on (core/handles.ts).
    getPrototypeOf: () => getStubPrototype(),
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
