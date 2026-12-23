// Service bindings between projects (statewalker/cellb.dev#192; statewalker-root ADR
// 2026-11-21-fragment-host-and-routing): `services: [{ binding, service, entrypoint? }]` naming
// another project a fragment host holds gives a binding whose transport follows placement.
//
// The target is the project's entrypoint (its default export, or a named `WorkerEntrypoint`).
// Where it runs: the binding asks the host per call (`ServiceResolver`), and the host answers
//   - `runtime`: the project is active in this runtime (every browser shard holds every fragment,
//     as a workerd service binding runs its target in the caller's process): in-runtime JS RPC;
//   - `link`: on another host, by the route table (HTTP to that host's link endpoint, the
//     fragment named in a header; statewalker/cellb.dev#447), or over a MessagePort: the call is a
//     request;
//   - `unavailable`: the project (or the caller) is not active: `ServiceUnavailableError`, at once.
//
// In the runtime a call carries what JS RPC carries on workerd: functions, `RpcTarget`s, stubs and
// class handles by reference, Requests, Responses and streams (statewalker/cellb.dev#651). A link
// carries only structured-cloneable values and at most one ReadableStream after them, so there
// anything else is refused, with an error naming the call; so it is in the answer.
import { deserializeError, serializeError } from "@statewalker/webrun-streams";
import { isRpcTarget } from "../core/durable-object.js";
import {
  asyncStub,
  cross,
  entrypointStub,
  exportStub,
  isClassHandle,
  REFUSE,
  RPC_PROPERTY,
  rpcCall,
  STUB,
  STUB_OF,
} from "../core/handles.js";
import type { StoredStubOrigins } from "../core/persistent-stub.js";
import type { CellRuntime, WorkerModule } from "../core/runtime.js";
import { H, type Send, withScheme } from "../transport/cells-link.js";
import { v8Codec } from "../v8/codec.js";
import { copyHostHeaders, nonAscii } from "../ws/fetch-text.js";
import {
  hostResponse,
  incomingRequest,
  type RedirectPolicy,
  reasonPhrase,
  WorkersResponse,
} from "../ws/workers-fetch.js";

/** A call through a binding whose project is not active (removed, never added, or unreachable). */
export class ServiceUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    // An own `name`, so it survives the error's trip back over a link.
    Object.defineProperty(this, "name", { value: "ServiceUnavailableError", enumerable: true });
  }
}

/** Where a binding's call runs: see the module's comment. */
export type ServicePlacement =
  | { readonly kind: "runtime"; readonly runtime: CellRuntime }
  | { readonly kind: "link"; readonly send: Send }
  | { readonly kind: "unavailable"; readonly reason: string };

/** The host's answer for a binding's `service`, asked per call. */
export type ServiceResolver = (service: string) => ServicePlacement | Promise<ServicePlacement>;

/** A binding as the configuration declares it; without `binding`, a stub read from storage. */
export interface ServiceBindingConfig {
  readonly binding?: string;
  readonly service: string;
  readonly entrypoint?: string;
  readonly props?: unknown;
}

// The entrypoints of each project runtime: its module and env, set by `createProjectRuntime`.
const projects = new WeakMap<CellRuntime, { module: WorkerModule; env: unknown }>();

/** Records a project runtime's Worker module, so bindings and links can reach its entrypoints. */
export function registerProjectEntrypoints(
  runtime: CellRuntime,
  module: WorkerModule,
  env: unknown,
): void {
  projects.set(runtime, { module, env });
}

/** A stub of a project runtime's entrypoint (`undefined`: its default export), with `props`. */
function entrypointOf(
  runtime: CellRuntime,
  entrypoint: string | undefined,
  props: unknown,
): Record<string, any> {
  const project = projects.get(runtime);
  if (!project) throw new Error("not a project runtime: it has no entrypoints");
  const target = entrypoint ? project.module[entrypoint] : project.module.default;
  if (!target || entrypoint === "default")
    throw new Error(
      entrypoint
        ? `the project exports no entrypoint "${entrypoint}"`
        : "the project has no default export",
    );
  // Each call a request of the target's own (its flags, its I/O context), as on workerd (#597).
  return entrypointStub(
    target,
    project.env,
    props,
    runtime.exports,
    undefined,
    undefined,
    undefined,
    (fn) => runtime.runEvent(fn),
  );
}

/** `services[B] → "s"` and the method: how errors name a call. */
const callName = (b: ServiceBindingConfig, method: string) =>
  `${b.binding === undefined ? "a stored stub" : `services[${b.binding}]`} → "${b.service}"${b.entrypoint ? ` ${b.entrypoint}` : ""}.${method}()`;

const refuse = (what: string, path: string, call: string) => {
  const e = new DOMException(
    `${call}: ${path} is ${what}; only structured-cloneable values and streams cross to a fragment on another host`,
    "DataCloneError",
  );
  return Object.defineProperty(e, "name", { value: e.name, enumerable: true });
};

const NativeReadableStream = globalThis.ReadableStream;
const NativeRequest = globalThis.Request;
const NativeResponse = globalThis.Response;

/**
 * Checks what crosses a link: refuses functions, `RpcTarget`s, stubs and class
 * handles, Requests and Responses (their bodies cross as streams), and more than one stream.
 * Returns the stream, if any.
 */
export function checkContract(
  value: unknown,
  path: string,
  call: string,
): ReadableStream | undefined {
  let stream: ReadableStream | undefined;
  const walk = (v: unknown, at: string, inCollection = false): void => {
    if (v === null || (typeof v !== "object" && typeof v !== "function")) return;
    const refused = (v as Record<symbol, unknown>)[REFUSE];
    if (typeof refused === "string") throw refuse("not serializable", at, call);
    const marks = v as Record<symbol, unknown>;
    if (marks[STUB] === true)
      // A stub made over a function or an RpcTarget on the way (core/handles.ts) is named for it.
      throw refuse(typeof marks[STUB_OF] === "string" ? marks[STUB_OF] : "a stub", at, call);
    if (typeof v === "function") throw refuse("a function", at, call);
    if (isRpcTarget(v)) throw refuse("an RpcTarget", at, call);
    if (isClassHandle(v)) throw refuse("a class handle", at, call);
    if (v instanceof NativeRequest || v instanceof NativeResponse)
      throw refuse(
        `a ${v instanceof NativeRequest ? "Request" : "Response"} (pass its body as a stream)`,
        at,
        call,
      );
    if (v instanceof NativeReadableStream) {
      if (inCollection)
        throw refuse("a stream inside a Map or Set (put it in an array or an object)", at, call);
      if (stream) throw refuse("a second stream (one stream per call and per answer)", at, call);
      stream = v;
      return;
    }
    if (Array.isArray(v)) {
      v.forEach((x, i) => {
        walk(x, `${at}[${i}]`, inCollection);
      });
      return;
    }
    if (Object.getPrototypeOf(v) === Object.prototype)
      for (const [k, x] of Object.entries(v)) walk(x, `${at}.${k}`, inCollection);
    if (v instanceof Map)
      for (const [k, x] of v) {
        walk(k, `${at} key`, true);
        walk(x, `${at}.get(…)`, true);
      }
    if (v instanceof Set) for (const x of v) walk(x, `${at} entry`, true);
  };
  walk(value, path);
  return stream;
}

// On a link: [4-byte length][V8 `[values, path]`][the stream's bytes]. `path` is where the stream
// sits in the values (array indexes and object keys; `undefined` there on the wire), or null
// when no stream follows: no value of the caller's is ever read as a stream.
type StreamPath = (string | number)[];

/** The values with the stream's slot left undefined, and the path to that slot. */
function takeStream(v: unknown, stream: ReadableStream): { value: unknown; path?: StreamPath } {
  if (v === stream) return { value: undefined, path: [] };
  if (Array.isArray(v)) {
    const out = [...v];
    for (const [i, x] of v.entries()) {
      const taken = takeStream(x, stream);
      if (taken.path) {
        out[i] = taken.value;
        return { value: out, path: [i, ...taken.path] };
      }
    }
  } else if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    for (const [k, x] of Object.entries(v)) {
      const taken = takeStream(x, stream);
      if (taken.path) return { value: { ...v, [k]: taken.value }, path: [k, ...taken.path] };
    }
  }
  return { value: v };
}

/** The stream put back at `path` in values decoded from a link. */
function putStream(value: unknown, path: StreamPath, stream: ReadableStream): unknown {
  if (!path.length) return stream;
  let at = value as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) {
    at = at?.[key] as Record<string | number, unknown>;
    if (!at || typeof at !== "object") throw new Error("a service link's stream path is invalid");
  }
  at[path[path.length - 1]] = stream;
  return value;
}

/** The values (and their stream) as a body: the values first, then the stream's bytes. */
function encodeFrame(value: unknown, stream: ReadableStream | undefined, call: string): BodyInit {
  let bytes: Uint8Array;
  try {
    const taken = stream ? takeStream(value, stream) : { value };
    bytes = v8Codec.encode([taken.value, taken.path ?? null]);
  } catch (err) {
    const e = new DOMException(`${call}: ${(err as Error)?.message ?? err}`, "DataCloneError");
    throw Object.defineProperty(e, "name", { value: e.name, enumerable: true });
  }
  const head = new Uint8Array(4 + bytes.length);
  new DataView(head.buffer).setUint32(0, bytes.length);
  head.set(bytes, 4);
  if (!stream) return head as BodyInit;
  const reader = stream.getReader();
  let sent = false;
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      if (!sent) {
        sent = true;
        c.enqueue(head);
        return;
      }
      const { done, value: chunk } = await reader.read();
      if (done) c.close();
      else c.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as ArrayBuffer));
    },
    cancel: (why) => reader.cancel(why),
  });
}

/** A body written by `encodeFrame`: its values, with the stream back in its place. */
async function decodeFrame(body: ReadableStream<Uint8Array> | null): Promise<unknown> {
  if (!body) throw new Error("an empty answer on a service link");
  const reader = body.getReader();
  let buf = new Uint8Array(0);
  const need = async (n: number) => {
    while (buf.length < n) {
      const { done, value } = await reader.read();
      if (done) throw new Error("a service link's message ended early");
      const next = new Uint8Array(buf.length + value.length);
      next.set(buf);
      next.set(value, buf.length);
      buf = next;
    }
  };
  await need(4);
  const length = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0);
  await need(4 + length);
  const [value, path] = v8Codec.decode(buf.subarray(4, 4 + length)) as [unknown, StreamPath | null];
  const rest = buf.subarray(4 + length);
  if (!path) {
    reader.releaseLock();
    return value;
  }
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      if (rest.length) c.enqueue(rest);
    },
    async pull(c) {
      const { done, value: chunk } = await reader.read();
      if (done) c.close();
      else c.enqueue(chunk);
    },
    cancel: (why) => reader.cancel(why),
  });
  return putStream(value, path, stream);
}

/** Refuses props a link's header cannot carry: it holds JSON (a stored stub's may hold more). */
function checkLinkProps(v: unknown, at: string, call: string): void {
  if (v === null || v === undefined || typeof v === "string" || typeof v === "boolean") return;
  if (typeof v === "number" && Number.isFinite(v)) return;
  if (Array.isArray(v)) {
    for (const [i, x] of v.entries()) checkLinkProps(x, `${at}[${i}]`, call);
    return;
  }
  checkContract(v, at, call);
  if (typeof v !== "object" || Object.getPrototypeOf(v) !== Object.prototype)
    throw refuse("not JSON", at, call);
  for (const [k, x] of Object.entries(v)) checkLinkProps(x, `${at}.${k}`, call);
}

/** The request kinds of a service link. */
const SERVICE_RPC = "service-rpc";
const SERVICE_FETCH = "service-fetch";

/**
 * A service binding: `fetch` and JS RPC on the target project's entrypoint, wherever `resolve`
 * places it at the time of each call. Its `fetch` follows redirects under `redirects`, the
 * compatibility flags of the project that holds it.
 */
export function serviceBinding(
  config: ServiceBindingConfig,
  resolve: ServiceResolver,
  redirects?: RedirectPolicy,
): Record<string, any> {
  const where = async (
    method: string,
  ): Promise<ServicePlacement & { kind: "runtime" | "link" }> => {
    let placement: ServicePlacement;
    try {
      placement = await resolve(config.service);
    } catch (err) {
      throw new ServiceUnavailableError(`${callName(config, method)}: ${(err as Error)?.message}`, {
        cause: err,
      });
    }
    if (placement.kind === "unavailable")
      throw new ServiceUnavailableError(`${callName(config, method)}: ${placement.reason}`);
    return placement;
  };
  const props = config.props ?? {};
  // `args` are the call's own copy. `refused`: why a link cannot carry what the caller passed.
  const invoke = async (method: string, args: unknown[], refused?: Error) => {
    const call = callName(config, method);
    const placement = await where(method);
    if (placement.kind === "runtime")
      return entrypointOf(placement.runtime, config.entrypoint, props)[method](...args);
    if (refused) throw refused;
    checkLinkProps(props, "the props", call);
    const body = encodeFrame(args, checkContract(args, "the arguments", call), call);
    const res = await sendOver(
      placement.send,
      new Request("http://cellb.internal/", {
        method: "POST",
        headers: { [H.kind]: SERVICE_RPC, ...linkHeaders(config, method) },
        body,
        ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
      } as RequestInit),
      call,
    );
    return decodeFrame(res.body);
  };
  const stub = asyncStub(
    (method, args) => invoke(method, args),
    async (req) => {
      const placement = await where("fetch");
      if (placement.kind === "runtime")
        return entrypointOf(placement.runtime, config.entrypoint, props).fetch(req);
      checkLinkProps(props, "the props", callName(config, "fetch"));
      // The bytes the request holds (fetch-text.ts): Worker code's text as its UTF-8.
      const headers = copyHostHeaders(req.headers);
      for (const [k, v] of Object.entries(linkHeaders(config))) headers.set(k, v);
      headers.set(H.kind, SERVICE_FETCH);
      headers.set(H.serviceUrl, req.url);
      return sendOver(
        placement.send,
        new Request("http://cellb.internal/", {
          method: req.method,
          headers,
          body: req.body,
          signal: null,
          ...(req.body ? { duplex: "half" } : {}),
        } as RequestInit),
        callName(config, "fetch"),
      );
    },
    true, // a ServiceStub, as on workerd
    redirects,
  );
  // The caller's values are copied at the call, as on workerd, and where it goes is known only
  // later: what a link would refuse is noted from the values as passed, which names them, before
  // the copy (structured clone refuses some first, without naming the call).
  const binding: Record<string, any> = new Proxy(stub, {
    get(target, prop) {
      const member = target[prop as string];
      if (prop === "dup") return () => binding;
      if (typeof prop === "symbol" || prop === "fetch") return member;
      if (typeof member !== "function") return member;
      const method = (...args: unknown[]) =>
        rpcCall(() => {
          let refused: Error | undefined;
          try {
            checkContract(args, "the arguments", callName(config, prop));
          } catch (err) {
            refused = err as Error;
          }
          let sent: unknown[];
          try {
            sent = cross(args);
          } catch (err) {
            // Refused everywhere, by the link's error where there is one: it names the value.
            throw refused ?? err;
          }
          return invoke(prop, sent, refused);
        }, cross);
      // An RpcProperty, as the stub's own methods are.
      Object.defineProperty(method, RPC_PROPERTY, { value: true });
      return method;
    },
  });
  return binding;
}

/**
 * Where a project's stored stubs of other projects lead (statewalker/cellb.dev#651): to the
 * project `resolve` finds under the name kept with them, at each call, as its bindings do.
 */
export function storedStubOrigins(
  self: string | undefined,
  resolve: ServiceResolver = () => ({
    kind: "unavailable",
    reason: "this project was loaded without `services`",
  }),
  redirects?: RedirectPolicy,
): StoredStubOrigins {
  return {
    self,
    stub: (service, name, props) =>
      exportStub(
        serviceBinding(
          { service, props, ...(name === "default" ? {} : { entrypoint: name }) },
          resolve,
          redirects,
        ),
        { name, props, of: service },
      ),
    async exports(service) {
      const placement = await resolve(service);
      if (placement.kind === "runtime") return placement.runtime.exports;
      throw new ServiceUnavailableError(
        `a stored stub → "${service}": ${
          placement.kind === "link"
            ? "it is on another host, where only its entrypoints are reached"
            : placement.reason
        }`,
      );
    },
  };
}

function linkHeaders(config: ServiceBindingConfig, method?: string): Record<string, string> {
  return {
    [H.entrypoint]: config.entrypoint ?? "",
    [H.props]: encodeURIComponent(JSON.stringify(config.props ?? {})),
    ...(method ? { [H.method]: method } : {}),
  };
}

/**
 * Sends one call over a link. A link that cannot be reached, or an answer that did not come from
 * a project's service handler (a shard or host without the fragment), is `ServiceUnavailableError`;
 * an error the call threw comes back as itself.
 */
async function sendOver(send: Send, req: Request, call: string): Promise<Response> {
  let res: Response;
  try {
    res = await send(withScheme(req));
  } catch (err) {
    throw new ServiceUnavailableError(`${call}: ${(err as Error)?.message ?? err}`, { cause: err });
  }
  const kind = res.headers.get(H.kind);
  if (kind === "error") {
    const err = deserializeError(await res.json()) as Error;
    if (err?.name === "ServiceUnavailableError")
      throw new ServiceUnavailableError(err.message, { cause: err });
    throw err;
  }
  if (kind !== "service") {
    const text = await res.text().catch(() => "");
    throw new ServiceUnavailableError(
      `${call}: the link answered ${res.status}${text ? ` (${text.slice(0, 200)})` : ""}`,
    );
  }
  // The answer as the entrypoint gave it, as workerd's Response: without the markers, its status
  // text the one it set (statewalker/cellb.dev#530), else the reason phrase if it is ASCII.
  const headers = new Headers(res.headers);
  headers.delete(H.kind);
  const statusText = headers.get(H.statusText);
  headers.delete(H.statusText);
  return new WorkersResponse(res.body, {
    status: res.status,
    statusText:
      statusText !== null
        ? decodeURIComponent(statusText)
        : nonAscii(res.statusText)
          ? ""
          : res.statusText,
    headers,
  });
}

/** Whether a request on a link is a service call (`serveServiceCall` answers it). */
export function isServiceCall(req: Request): boolean {
  const kind = req.headers.get(H.kind);
  return kind === SERVICE_RPC || kind === SERVICE_FETCH;
}

/** An error as the caller gets it back: its name too (a RangeError stays one by name). */
const errorAnswer = (e: unknown, status = 500) =>
  Response.json(
    { ...serializeError(e), ...(e instanceof Error ? { name: e.name } : {}) },
    { status, headers: { [H.kind]: "error" } },
  );

/**
 * The far side of a link: runs a service call (`isServiceCall`) on `runtime`'s entrypoint and
 * answers it. `runtime` undefined: the project is not here (`ServiceUnavailableError`).
 */
export async function serveServiceCall(
  req: Request,
  runtime: CellRuntime | undefined,
  why = "the fragment is not active here",
): Promise<Response> {
  const kind = req.headers.get(H.kind);
  const entrypoint = req.headers.get(H.entrypoint) || undefined;
  const method = req.headers.get(H.method) ?? "";
  const call = `${entrypoint ?? "default"}.${kind === SERVICE_FETCH ? "fetch" : method}()`;
  try {
    if (!runtime) throw new ServiceUnavailableError(`${call}: ${why}`);
    let props: unknown = {};
    try {
      props = JSON.parse(decodeURIComponent(req.headers.get(H.props) ?? "%7B%7D"));
    } catch {
      throw new Error("invalid service props");
    }
    const target = entrypointOf(runtime, entrypoint, props);
    if (kind === SERVICE_FETCH) {
      const url = req.headers.get(H.serviceUrl);
      if (!url) throw new Error("a service fetch without its url");
      const headers = new Headers(req.headers);
      for (const h of Object.values(H)) headers.delete(h);
      const inner = new Request(url, {
        method: req.method,
        headers,
        body: req.body,
        ...(req.body ? { duplex: "half" } : {}),
      } as RequestInit);
      // A request that arrived: the caller's own stub follows a redirect, not this one
      // (statewalker/cellb.dev#532).
      const answer = (await target.fetch(incomingRequest(inner))) as Response;
      // The bytes of the answer: the UTF-8 of what Worker code set (statewalker/cellb.dev#530).
      const res = hostResponse(answer);
      const out = new Headers(res.headers);
      out.set(H.kind, "service");
      // Its reason phrase, an empty one too (statewalker/cellb.dev#274): the caller reads it
      // whatever the link's status line says.
      out.set(H.statusText, encodeURIComponent(reasonPhrase(answer)));
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers: out,
      });
    }
    const args = (await decodeFrame(req.body)) as unknown[];
    if (!Array.isArray(args)) throw new Error("a service call without its arguments");
    const result = await target[method](...args);
    const stream = checkContract(result, "the result", call);
    return new Response(encodeFrame(result, stream, call), {
      headers: { [H.kind]: "service", "content-type": "application/x-cellb-values" },
    });
  } catch (e) {
    return errorAnswer(e, e instanceof ServiceUnavailableError ? 503 : 500);
  }
}
