/**
 * CellB and workerd instances in one cluster (statewalker/cellb.dev#270): a request for a
 * Durable Object that a live node of the other runtime owns goes to that node, over workerd's
 * cluster port (node-cluster.ts: a CONNECT, then one Cap'n Proto RPC session per peer), as
 * workerd instances forward among themselves:
 *
 *   WorkerdDebugPort.getActor(service, class, actor id) → WorkerdBootstrap
 *     .startEvent() → EventDispatcher
 *       .getHttpService() → HttpService.request(...)      fetch and WebSocket upgrades
 *       .jsRpcSession() → JsRpcTarget.call(method, args)   stub calls (V8-serialized values)
 *       .runAlarm(time, retry)                             an alarm fired on another node
 *
 * `workerdPeers` is the runtime's `peers` (the calling side); `workerdDebugPort` is what this
 * node serves its own objects with (the answering side). Neither holds a socket: `dial` opens a
 * session and a transport serves the debug port — TCP on Node (node-peers.ts), a relay to TCP in
 * a browser (browser-peers.ts). Both need the cluster's key (workerd's WORKERD_CLUSTER_KEY).
 *
 * Values cross as V8 serialization; stubs, functions and streams inside them are refused, as
 * they are between CellB nodes.
 */

import * as $ from "capnp-es";
import { type ObjectEndpoint, runInDurableObject } from "../core/namespace.js";
import { CellOwnedElsewhereError, DurableObjectRoutingError } from "../core/object-host.js";
import type { CellRuntime } from "../core/runtime.js";
import {
  storageOfWorkerdActor,
  workerdActorClass,
  workerdStateStorage,
} from "../core/workerd-state.js";
import { currentSpanContext, type SpanContext, withRemoteParent } from "../telemetry/tracer.js";
import { deserialize, serialize } from "../v8/serialize.js";
import { incomingRequest } from "../ws/workers-fetch.js";
import { fetchVia, httpService } from "./http.js";
import { type Client, PromisedCap, type RpcConnection, RpcError } from "./rpc.js";
import { HttpService$Client } from "./schema/capnp/compat/http-over-capnp.js";
import {
  EventDispatcher$Client,
  EventDispatcher$Server,
  JsRpcSession$Client,
  JsRpcTarget$Client,
  JsRpcTarget$Server,
  type JsRpcTarget$Server$Target,
  type SpanContext as SpanContextStruct,
  type WorkerdBootstrap_StartEvent$Params,
  WorkerdBootstrap$Client,
  WorkerdBootstrap$Server,
  WorkerdDebugPort$Client,
  WorkerdDebugPort$Server,
} from "./schema/workerd/io/worker-interface.js";

/** What the peers need of a workerd-format bucket (workerd-cells.ts). */
export interface WorkerdCluster {
  node: string;
  locate(cellKey: string): Promise<{ node: string; address: string } | undefined>;
  nodeAddress(node: string): Promise<string | undefined>;
  advertise(address: string): Promise<void>;
}

/**
 * The caller's span as `startEvent.userSpanContext` (workerd's `SubrequestMetadata::userSpanParent`
 * across cluster peers): the target's spans continue its trace (statewalker/cellb.dev#515). A
 * trace id's hex is `high` then `low`, as workerd's TraceId prints it.
 */
export function writeUserSpanContext(
  p: WorkerdBootstrap_StartEvent$Params,
  span: SpanContext | undefined,
): void {
  if (!span || !/^[0-9a-f]{32}$/.test(span.traceId)) return;
  const c = p._initUserSpanContext();
  const id = c._initTraceId();
  id.high = BigInt(`0x${span.traceId.slice(0, 16)}`);
  id.low = BigInt(`0x${span.traceId.slice(16)}`);
  if (/^[0-9a-f]{16}$/.test(span.spanId) && !/^0+$/.test(span.spanId))
    c.info.spanId = BigInt(`0x${span.spanId}`);
  else c.info.empty = true;
  c._initTraceFlags()._initValue().set = span.flags & 0xff;
}

/** The caller's span a peer's `startEvent` carries, if it carries one (a zero trace id is none). */
export function readUserSpanContext(
  p: WorkerdBootstrap_StartEvent$Params,
): SpanContext | undefined {
  if (!p._hasUserSpanContext()) return undefined;
  const c: SpanContextStruct = p.userSpanContext;
  if (!c._hasTraceId()) return undefined;
  const hex = (v: bigint) => v.toString(16).padStart(16, "0");
  const traceId = hex(c.traceId.high) + hex(c.traceId.low);
  if (/^0+$/.test(traceId)) return undefined;
  const spanId = c.info._isSpanId ? hex(c.info.spanId) : "";
  const value = c._hasTraceFlags() ? c.traceFlags.value : undefined;
  // No sampling decision upstream: as workerd, the trace is sampled.
  const flags = value?._isSet ? value.set : 1;
  return { traceId, spanId, flags };
}

const notImplemented = (what: string) => async () => {
  throw new RpcError(`${what} is not supported by CellB`, "unimplemented");
};

/** Opens an RPC session to instance `node` at `address` (CONNECT with the cluster key's MAC). */
export type DialPeer = (o: {
  address: string;
  node: string;
  key: string;
}) => Promise<RpcConnection>;

/**
 * A service of this node that peers reach (workerd's `resolve_peer_cache`): answers a request,
 * `from` the cluster node that sent it on (its `forwardedBy`), if one did.
 */
export type PeerService = (from: string | undefined, request: Request) => Promise<Response>;

/** The runtime's `peers` in a cluster with workerd instances. */
export function workerdPeers(
  bucket: WorkerdCluster,
  o: { key: string; scriptName?: string; dial: DialPeer },
): NonNullable<import("../core/runtime.js").CellRuntimeOptions["peers"]> & {
  /** Ends the sessions to peers. */
  close(): void;
  /**
   * Sends `request` to service `service` of node `node` at `address`, as one this node forwards
   * (workerd's `ClusterNode::peer_service`: `WorkerdDebugPort.getEntrypoint`, then `startEvent`
   * naming this node as `forwardedBy`, over the session to the node); the answer's head comes
   * as it arrives. Fails as the session does.
   */
  serviceFetch(node: string, address: string, service: string, request: Request): Promise<Response>;
} {
  const service = o.scriptName ?? "worker";
  /** One session per peer instance, dropped when it closes. */
  const sessions = new Map<string, Promise<WorkerdDebugPort$Client>>();
  const conns = new Set<{ close(): void }>();
  const session = (node: string, address: string) => {
    const k = `${node}@${address}`;
    let s = sessions.get(k);
    if (!s) {
      s = o.dial({ address, node, key: o.key }).then((conn) => {
        conns.add(conn);
        conn.onClosed(() => {
          sessions.delete(k);
          conns.delete(conn);
        });
        return new WorkerdDebugPort$Client(conn.bootstrap() as never);
      });
      s.catch(() => sessions.delete(k));
      sessions.set(k, s);
    }
    return s;
  };
  /** A failure of the owner as the runtime routes on it. */
  const routing = (cellKey: string, e: unknown): Error => {
    if (e instanceof RpcError && e.moved) return new CellOwnedElsewhereError(cellKey);
    if (e instanceof RpcError && e.type === "disconnected")
      return new DurableObjectRoutingError(cellKey, { cause: e });
    if (e instanceof RpcError) {
      // A failure of the object's code: an Error as workerd reports it ("Error: message").
      // (kj's tunneled form: "remote." for each worker it crossed, then "jsg." or a failed
      // expectation's "expected …; jsg." — workerd's tunneledErrorType.)
      const m =
        /^(?:remote\.)*(?:(?:expected|broken\.)[^;]*; )?(?:jsg(?:-internal)?\.)?(\w*Error): ([\s\S]*)$/.exec(
          e.message,
        );
      const err = new Error(m ? m[2] : e.message);
      if (m) err.name = m[1];
      return err;
    }
    return e as Error;
  };
  return {
    close() {
      for (const c of [...conns]) c.close();
      sessions.clear();
    },
    async serviceFetch(node, address, name, request) {
      const port = await session(node, address);
      const http = port
        .getEntrypoint((p) => {
          p.service = name;
        })
        .getEntrypoint()
        .startEvent((p) => {
          p.forwardedBy = bucket.node;
        })
        .getDispatcher()
        .getHttpService()
        .getHttp();
      return fetchVia(http, request);
    },
    async ownerOf(cellKey) {
      return (await bucket.locate(cellKey))?.node;
    },
    link() {
      throw new Error("workerd peers are reached through endpoint()");
    },
    async endpoint(owner, cellKey, name) {
      const address = await bucket.nodeAddress(owner);
      if (!address) throw new DurableObjectRoutingError(cellKey, { ownerGone: true });
      const [storage, actorId] = cellKey.split("/");
      // A bundled service's object is a class of that service's own Worker (`<script>-kv`'s
      // `KVNamespace`), as a workerd node names it (statewalker/cellb.dev#538).
      const actorClass = workerdActorClass(storage, service);
      let port: WorkerdDebugPort$Client;
      try {
        port = await session(owner, address);
      } catch (e) {
        throw new DurableObjectRoutingError(cellKey, { cause: e });
      }
      const dispatcher = (span = currentSpanContext()) =>
        port
          .getActor((p) => {
            p.service = actorClass.service;
            p.entrypoint = actorClass.className;
            p.actorId = actorId;
            // As workerd's cluster peers: the name `idFromName()` was given, empty included.
            if (name !== undefined) p.actorName = name;
          })
          .getActor()
          .startEvent((p) => {
            p.forwardedBy = bucket.node;
            writeUserSpanContext(p, span);
          })
          .getDispatcher();
      const ep: ObjectEndpoint = {
        async fetch(req) {
          try {
            return await fetchVia(dispatcher().getHttpService().getHttp(), req);
          } catch (e) {
            throw routing(cellKey, e);
          }
        },
        async call(method, args) {
          const d = dispatcher();
          const s = d.jsRpcSession();
          try {
            const r = await s
              .getTopLevel()
              .call((p) => {
                p.methodName = method;
                const bytes = serialize(args);
                p._initOperation()
                  ._initCallWithArgs()
                  ._initV8Serialized(bytes.length)
                  .copyBuffer(bytes);
              })
              .promise();
            const v = r.result.v8Serialized.toUint8Array();
            return v.length ? deserialize(v) : undefined;
          } catch (e) {
            throw routing(cellKey, e);
          } finally {
            // Dropping the session ends it (workerd's JsRpcSession).
            (s.getSession() as unknown as { client: Client }).client?.close?.();
          }
        },
      };
      return ep;
    },
  };
}

/**
 * The local stub of an object this node holds (undefined: a class this runtime does not host),
 * named by `actorName` only if hashing it gives `actorId` (workerd's `peer_actor_id`: a peer
 * with a bug cannot rename the object).
 */
function stubOf(
  runtime: CellRuntime,
  className: string,
  actorId: string,
  actorName: string | undefined,
) {
  const binding = Object.entries(runtime.durableObjectBindings).find(
    ([, c]) => c === className,
  )?.[0];
  if (!binding) return undefined;
  // This node's object only: never forwarded again (as workerd answers `moved`).
  const ns = (runtime.localNamespace?.(binding) ?? runtime.env[binding]) as {
    idFromString(s: string): unknown;
    idFromName(s: string): { toString(): string };
    get(id: unknown): Record<string, (...a: unknown[]) => Promise<unknown>> & {
      fetch(r: Request): Promise<Response>;
    };
  };
  const named = actorName === undefined ? undefined : ns.idFromName(actorName);
  return ns.get(named?.toString() === actorId ? named : ns.idFromString(actorId));
}

/** A refusal because this node does not hold the object (the caller asks the bucket again). */
const notHere = (e: unknown): boolean => {
  for (
    let x = e as { name?: string; cause?: unknown } | undefined, i = 0;
    x && i < 5;
    x = x.cause as never, i++
  )
    if (x.name === "CellOwnedElsewhereError") return true;
  return /owned by another node/.test(String((e as Error)?.message ?? e));
};
const asRpcError = (cellKey: string, e: unknown): Error =>
  notHere(e)
    ? RpcError.moved(`${cellKey} is not owned by this node`)
    : // "jsg.": an error workerd throws to the caller's code as it was (its tunneled form);
      // without it, workerd shows the caller an internal error.
      new RpcError(`jsg.${(e as Error)?.name ?? "Error"}: ${(e as Error)?.message ?? String(e)}`);

/**
 * The top-level target of a JS RPC session and the session's promise, which resolves to null
 * (workerd's JsRpcSession: kj's caller then takes the session as over) once the caller has
 * dropped the target and no call made through it is still running or unanswered. workerd
 * 1.20261217.1 drops the target right after pipelining its call, so settling at the drop, or
 * before the call's return is sent, loses the call.
 */
export function jsRpcSessionServer(call: JsRpcTarget$Server$Target["call"]): {
  top: JsRpcTarget$Server;
  over: Promise<null>;
} {
  let ended!: () => void;
  const over = new Promise<null>((res) => {
    ended = () => res(null);
  });
  let running = 0;
  let dropped = false;
  const top = new JsRpcTarget$Server({
    async call(params, res) {
      running++;
      try {
        return await call(params, res);
      } finally {
        // After the call's return is on the wire: workerd takes a session that settles first
        // as lost ("Network connection lost"), its call with it.
        if (--running === 0 && dropped) setTimeout(ended, 0);
      }
    },
  });
  const close = top.close.bind(top);
  top.close = () => {
    close();
    dropped = true;
    if (running === 0) ended();
  };
  return { top, over };
}

/**
 * What this runtime serves its objects to workerd peers with: the bootstrap of each session a
 * peer opens (a `WorkerdDebugPort`), whatever carries it.
 */
export function workerdDebugPort(
  runtime: CellRuntime,
  o: {
    scriptName?: string;
    /**
     * The services peers reach by name (`getEntrypoint`): a cluster's cache services, as
     * workerd's `resolve_peer_cache` serves those alone.
     */
    services?: (name: string) => PeerService | undefined;
  } = {},
): () => Client {
  const service = o.scriptName;
  /** The bootstrap of service `serve` for one request: only HTTP, as a cache service answers. */
  const entrypoint = (serve: PeerService) =>
    new WorkerdBootstrap$Client(
      new WorkerdBootstrap$Server({
        async startEvent(p, results) {
          // Only a peer names itself (workerd's `forwardedBy`); empty is none.
          const from = p.forwardedBy || undefined;
          const unsupported = notImplemented("A cache service's events other than HTTP");
          results.dispatcher = new EventDispatcher$Client(
            new EventDispatcher$Server({
              async getHttpService(_q, r) {
                r.http = new HttpService$Client(httpService((req) => serve(from, req)));
              },
              jsRpcSession: unsupported,
              runAlarm: unsupported,
              sendTraces: unsupported,
              prewarm: async () => {},
              runScheduled: unsupported,
              obsolete5: unsupported,
              obsolete6: unsupported,
              obsolete7: unsupported,
              queue: unsupported,
              tailStreamSession: unsupported,
              abandonAlarm: unsupported,
              restoreService: unsupported,
              restoreRpcStub: unsupported,
              udpConnect: unsupported,
              onHibernate: unsupported,
              openUdp: unsupported,
            }),
          );
        },
      }),
    );
  const actor = (className: string, actorId: string, actorName: string | undefined) => {
    const cellKey = `${className}/${actorId}`;
    return new WorkerdBootstrap$Client(
      new WorkerdBootstrap$Server({
        async startEvent(p, results) {
          // The caller's span on the other node: the object's spans continue its trace.
          const parent = readUserSpanContext(p);
          const traced = <R>(fn: () => R): R => withRemoteParent(parent, fn);
          results.dispatcher = new EventDispatcher$Client(
            new EventDispatcher$Server({
              async getHttpService(_q, r) {
                r.http = new HttpService$Client(
                  httpService(async (req) => {
                    const stub = stubOf(runtime, className, actorId, actorName);
                    if (!stub) throw new RpcError(`no class ${className} here`);
                    try {
                      // A request that arrived: the stub hands a redirect back
                      // (statewalker/cellb.dev#532).
                      return await traced(() => stub.fetch(incomingRequest(req)));
                    } catch (e) {
                      throw asRpcError(cellKey, e);
                    }
                  }),
                );
              },
              async jsRpcSession(_q, r) {
                const { top, over } = jsRpcSessionServer(async (params, res) => {
                  const dbg = (m: string) =>
                    (globalThis as { process?: { env?: Record<string, string> } }).process?.env
                      ?.CELLB_PEER_DEBUG && console.error(`cellb jsrpc ${cellKey}: ${m}`);
                  dbg("call");
                  const stub = stubOf(runtime, className, actorId, actorName);
                  if (!stub) throw new RpcError(`no class ${className} here`);
                  const method = params._isMethodName
                    ? params.methodName
                    : [...params.methodPath].join(".");
                  const op = params.operation;
                  const raw = op._isCallWithArgs
                    ? op.callWithArgs.v8Serialized.toUint8Array()
                    : new Uint8Array();
                  const args = raw.length ? (deserialize(raw) as unknown[]) : [];
                  dbg(`method ${method}, ${args.length} args`);
                  let value: unknown;
                  try {
                    value = await traced(() =>
                      op._isCallWithArgs
                        ? stub[method](...args)
                        : (stub as unknown as Record<string, unknown>)[method],
                    );
                  } catch (e) {
                    throw asRpcError(cellKey, e);
                  }
                  dbg(`returned ${typeof value}`);
                  const bytes = serialize(value);
                  res._initResult()._initV8Serialized(bytes.length).copyBuffer(bytes);
                });
                r.topLevel = new JsRpcTarget$Client(top);
                r.session = new JsRpcSession$Client(new PromisedCap(over) as never);
              },
              async runAlarm(_q, r) {
                // workerd fires an object's alarm on its owner: open it here, with no event of
                // its own; its stored alarm, scheduled as it opens, runs when due.
                const stub = stubOf(runtime, className, actorId, actorName);
                try {
                  if (stub) await runInDurableObject(stub as never, async () => {});
                } catch (e) {
                  throw asRpcError(cellKey, e);
                }
                r._initResult().retry = false;
              },
              sendTraces: notImplemented("sendTraces"),
              prewarm: async () => {},
              runScheduled: notImplemented("runScheduled"),
              obsolete5: notImplemented("obsolete5"),
              obsolete6: notImplemented("obsolete6"),
              obsolete7: notImplemented("obsolete7"),
              queue: notImplemented("queue"),
              tailStreamSession: notImplemented("tailStreamSession"),
              abandonAlarm: notImplemented("abandonAlarm"),
              restoreService: notImplemented("restoreService"),
              restoreRpcStub: notImplemented("restoreRpcStub"),
              udpConnect: notImplemented("udpConnect"),
              onHibernate: notImplemented("onHibernate"),
              openUdp: notImplemented("openUdp"),
            }),
          );
        },
      }),
    );
  };
  /**
   * The storage of the object a peer names as class `className` of Worker `worker`: of the
   * project's Worker, or of one of its bundled services' (`<script>-kv`'s `KVNamespace`:
   * `workerdActorClass`). Without the script's name, any Worker's, a bundled service's by the
   * kind its name ends with.
   */
  const storageOf = (worker: string, className: string): string | undefined => {
    if (service !== undefined) return storageOfWorkerdActor(worker, className, service);
    const known = new Set(Object.values(runtime.durableObjectBindings));
    const kind = /-([\w.-]+)$/.exec(worker)?.[1];
    const bundled =
      kind && /^[\w.-]+$/.test(className) && workerdStateStorage(`${kind}/${className}`);
    return bundled && !known.has(className) && known.has(bundled) ? bundled : className;
  };
  return () =>
    new WorkerdDebugPort$Server({
      async getActor(params, results) {
        // As workerd's `resolve_peer_actor`: a Worker it runs, then a class of that Worker.
        const storage = storageOf(params.service, params.entrypoint);
        if (storage === undefined) throw new RpcError(`Worker "${params.service}" not found`);
        if (!Object.values(runtime.durableObjectBindings).includes(storage))
          throw new RpcError(
            `no clustered Durable Object class "${params.entrypoint}" in "${params.service}"`,
          );
        // The name `idFromName()` was given, empty included, when the peer sent one (a set Text:
        // `actorName` is pointer 3).
        const name = $.utils.isNull($.utils.getPointer(3, params as never))
          ? undefined
          : params.actorName;
        results.actor = actor(storage, params.actorId, name);
      },
      async getEntrypoint(params, results) {
        // As workerd's `resolve_peer_cache`: a clustered cache service of this node, by name.
        const serve = o.services?.(params.service);
        if (!serve) throw new RpcError(`jsg.Error: no clustered cache "${params.service}"`);
        results.entrypoint = entrypoint(serve);
      },
    }) as unknown as Client;
}
