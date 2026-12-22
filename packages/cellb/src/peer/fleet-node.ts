import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { NodeFilesApi } from "@statewalker/webrun-files-node";
import { nodeSqliteOpener } from "../adapters/node-sqlite.js";
import { celldBucket } from "../bucket/celld-cells.js";
import type { ObjectStore } from "../bucket/object-store.js";
import { s3ObjectStore } from "../bucket/s3-object-store.js";
import { sqliteObjectStore } from "../bucket/sqlite-object-store.js";
import { workerdBucket } from "../bucket/workerd-cells.js";
import type { ContainerEngine } from "../container.js";
import { withClientAddress } from "../core/client-address.js";
import { type NetworkOptions, PRIVATE_NETWORK } from "../core/network.js";
import type { CellRuntime } from "../core/runtime.js";
import { bucketFormatOf, chooseStorageFormat } from "../core/storage-format.js";
import {
  type CloudflareImportOptions,
  cloudflareImport,
  cloudflareWakeRoute,
} from "../migrate/cloudflare-import.js";
import { loadNodeProject, readWranglerConfig } from "../project/node-project.js";
import {
  type CreatedTelemetry,
  createTelemetry,
  type TelemetrySettings,
  telemetryFromEnvironment,
} from "../telemetry/index.js";
import { startWorkerdClusterPort, workerdPeers } from "../workerd-peer/node-peers.js";
import { withUpgrade } from "../ws/upgrade.js";
import { bridgeUpgrade, celldPeers, startCelldPeerServer } from "./celld-peer.js";
import { createLogFollower } from "./log-follower.js";
import { createLogLeader } from "./log-leader.js";
import { createLogRecoverer } from "./log-recoverer.js";
import {
  sendAnswer,
  sendInternalError,
  servesAsWorkerd,
  withClientSignal,
} from "./workerd-http.js";

/**
 * A cellb node in a celld fleet, as `celld --bucket …` runs one: the project's Worker on a
 * public HTTP listener, its cells in the fleet bucket under celld's ownership records, and
 * celld's peer tunnel on an internal listener, so celld nodes and other cellb nodes route a
 * cell's requests to whichever node owns it, and this node routes to them.
 */
export interface FleetNodeOptions {
  /** The wrangler project. */
  dir: string;
  /** The fleet bucket on S3 (`s3://NAME[/PREFIX]`), parsed. Or give `store`. */
  bucket?: { name: string; prefix: string };
  endpoint?: string;
  region?: string;
  credentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
  /** Instead of `bucket`: any ObjectStore (tests, a celld dev `objects.sqlite3`). */
  store?: ObjectStore;
  /** This node's name in the fleet (default `cellb-<random>`, as celld names its nodes). */
  node?: string;
  /** Public Worker listener, IP:PORT (default 127.0.0.1:8080; port 0: any free port). */
  listen?: string;
  /** Peer listener, IP:PORT (default 127.0.0.1:0). */
  internalListen?: string;
  /** The address peers dial, when it differs from the internal listener's. */
  advertise?: string;
  /** The node lease (default 10 s, celld's). */
  leaseTtlMs?: number;
  /**
   * A directory for the cells' local SQLite files (default: memory; the bucket is the copy), the
   * log-tier segments this node holds for celld leaders (default: a directory of its own under
   * the OS temp dir), and the cache of the KV values over 64 KiB it read or wrote (`kv/blob-cache/`,
   * as a workerd cluster node's state directory holds it; default: memory, at most 1 GiB, workerd's
   * `kv.js` limit). Give one on a disk that survives a restart.
   */
  data?: string;
  /** On close, how long requests in flight may take to finish (default 5 s). */
  drainMs?: number;
  /**
   * celld's CELLD_DURABILITY: "fleet" (default, as celld) leads a log tier session, so commits
   * are acknowledged once followers hold them; "bucket" acknowledges on the bucket alone.
   */
  durability?: "fleet" | "bucket";
  /**
   * The bucket's format: workerd's cluster (`workerd serve --cluster-addr`): this node speaks
   * workerd's cluster port at `internalListen`, with `clusterKey` (workerd's
   * WORKERD_CLUSTER_KEY); or celld's fleet, deprecated (celld's peer tunnel and log tier).
   * Default: the one the bucket holds (a celld fleet is kept, with a deprecation warning through
   * `log`: its conversion to workerd's format is to come, statewalker/cellb.dev#326), else
   * CELLB_STORAGE_FORMAT, else workerd's.
   */
  format?: "celld" | "workerd";
  /** The cluster's key, for the workerd format. */
  clusterKey?: string;
  /**
   * The node's own messages: the deprecation warning of a celld fleet (default console.warn), and
   * the project host's diagnostics, such as what stays behind of the data CellB 0.29 left in the
   * bucket (default stderr).
   */
  log?: (message: string) => void;
  /**
   * The engine that runs the project's `containers` classes (their images under
   * `cellb.containers`; Wasmer or Lifo from @statewalker/cellb-containers). A cell's container
   * runs on the node that owns the cell: when the cell moves, the next owner's engine starts the
   * same image. Without one, those classes are reported in `unsupported`.
   */
  containers?: ContainerEngine;
  /**
   * Lazy migration from Cloudflare (`--migrate-from`, statewalker/cellb.dev#325): each named
   * object copies itself from the Worker wrapped with `@rivet-dev/durable-object-migrator` the
   * first time this node opens it, and `POST /__migrate/<BINDING>/wake?name=` opens one (what
   * `cellb migrate backfill` calls).
   */
  migrateFrom?: CloudflareImportOptions;
  /**
   * Traces and logs, as workerd exports them (`telemetryFromEnvironment`: OTEL_EXPORTER_OTLP_*
   * to a collector, or WORKERD_OTEL=1 into the bucket's `services/telemetry/`, as a workerd
   * cluster's bundled telemetry Worker writes them). Off by default.
   */
  telemetry?: TelemetrySettings;
  /**
   * The addresses the Worker's own fetch(), connect() and WebSocket may reach: public ones only
   * by default, as `workerd serve` (`PRIVATE_NETWORK` opens private and loopback addresses, as
   * workerd's `network = (allow = ["public", "private"])`; `--allow-private-network`). The
   * bucket, the peers and the bindings are not filtered.
   */
  network?: NetworkOptions;
}

export interface FleetNode {
  node: string;
  /** `http://host:port` of the public listener. */
  url: string;
  /** The peer address in the node record. */
  addr: string;
  runtime: CellRuntime;
  unsupported: string[];
  /** What CellB runs differently from workerd for the project (`ProjectRuntime.warnings`). */
  warnings: string[];
  /** Stops listening, releases every cell and deletes the node record. Idempotent. */
  close(): Promise<void>;
}

/** How long a leaving node keeps its open connections for requests already sent on them. */
const LINGER_MS = 500;

/**
 * The node's telemetry: with WORKERD_OTEL=1 its rows go into the bucket under
 * `services/telemetry/` (workerd's `ClusterBucket` puts the telemetry Worker's files there,
 * after the bucket's prefix, which the store applies).
 */
function nodeTelemetry(o: FleetNodeOptions, node: string, store: ObjectStore) {
  if (!o.telemetry || o.telemetry.kind === "off") return undefined;
  return createTelemetry(o.telemetry, {
    instanceId: node,
    store: {
      async put(key, bytes) {
        await store.put(`services/telemetry/${key}`, bytes);
      },
    },
    onError: (e) => console.warn(`telemetry: ${(e as Error)?.message ?? e}`),
  });
}

/**
 * A node's state directory, as a workerd cluster node's `<state>`: what workerd's services keep
 * on the node's own disk (KV's blob cache, `kv/blob-cache/`). Without a data directory, the
 * node's memory (its `files`).
 */
const stateFilesOf = (data: string | undefined) =>
  data ? { stateFiles: new NodeFilesApi({ rootDir: resolve(data) }) } : {};

const hostPort = (s: string, what: string): [string, number] => {
  const i = s.lastIndexOf(":");
  const port = Number(s.slice(i + 1));
  if (i <= 0 || !Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error(`${what} must be IP:PORT, got ${JSON.stringify(s)}`);
  return [s.slice(0, i).replace(/^\[|\]$/g, ""), port];
};

/** The S3 bucket of `o` (each caller gets a store of its own). */
function s3StoreOf(o: FleetNodeOptions): ObjectStore {
  if (!o.bucket) throw new Error("startFleetNode needs `bucket` or `store`");
  if (!o.credentials) throw new Error("an S3 bucket needs credentials");
  return s3ObjectStore({
    endpoint: o.endpoint ?? `https://s3.${o.region ?? "us-east-1"}.amazonaws.com`,
    bucket: o.bucket.name,
    prefix: o.bucket.prefix,
    region: o.region ?? "us-east-1",
    ...o.credentials,
  });
}

/** How `cellb serve` and startFleetNode name celld's deprecated format, in messages. */
const NAME_CELLD = '--format celld, or format: "celld"';

/**
 * The format of a node that names none: the one its bucket holds (a celld fleet is kept, with a
 * deprecation warning), else CELLB_STORAGE_FORMAT, else workerd's cluster, whose key it needs
 * (core/storage-format.ts).
 */
async function fleetFormatOf(o: FleetNodeOptions): Promise<"celld" | "workerd"> {
  const name = o.bucket
    ? `bucket s3://${o.bucket.name}${o.bucket.prefix ? `/${o.bucket.prefix}` : ""}`
    : "the fleet's bucket";
  const held = await bucketFormatOf(o.store ?? s3StoreOf(o));
  const format = chooseStorageFormat(
    undefined,
    () => (held ? { format: held, name } : undefined),
    o.log,
    NAME_CELLD,
  );
  if (format === "workerd" && !o.clusterKey)
    throw new Error(
      held === "workerd"
        ? `${name} holds a workerd cluster: its nodes need the cluster key (--cluster-key or WORKERD_CLUSTER_KEY; clusterKey)`
        : `${name} holds no fleet yet, so its objects are kept in workerd's storage format: a ` +
            "workerd cluster's nodes need the cluster key (--cluster-key or WORKERD_CLUSTER_KEY; " +
            `clusterKey). For a fleet in celld's deprecated format, name it (${NAME_CELLD}).`,
    );
  return format;
}

/** Starts a node of a fleet: it listens, records itself in the fleet bucket and serves the cells it owns. */
export async function startFleetNode(o: FleetNodeOptions): Promise<FleetNode> {
  if ((o.format ?? (await fleetFormatOf(o))) === "workerd") return startWorkerdFleetNode(o);
  const node = o.node ?? `cellb-${randomBytes(6).toString("hex")}`;
  const s3 = () => s3StoreOf(o);
  // The bucket's close() closes its store: it gets one of its own.
  const store = o.store ?? s3();
  // celld's log tier: this node leads a session (its commits acknowledged by followers) unless
  // durability is "bucket", recovers dead leaders' sessions, and follows other leaders.
  const fleetDurability = (o.durability ?? "fleet") === "fleet";
  let leader: ReturnType<typeof createLogLeader> | undefined;
  const recoverer = createLogRecoverer({ store: o.store ?? s3(), node });
  const bucket = celldBucket(o.store ?? s3(), {
    node,
    leaseTtlMs: o.leaseTtlMs,
    // a predecessor under our name that died leading a session: recovered before we start
    recoverPredecessor: async () => {
      await recoverer.recover(node);
    },
    // a dead owner's session, recovered at the takeover of one of its cells (celld does so)
    recoverDead: (dead) => recoverer.recover(dead),
    onLogLost: () => leader?.lost(),
  });
  const otel = nodeTelemetry(o, node, store);
  const project = await loadNodeProject(o.dir, {
    telemetry: otel?.telemetry,
    // "normal": the bucket replaces a cell's file whenever this node takes the cell, and a local
    // copy is vouched for only after its close checkpointed (and synced) it.
    openSql: nodeSqliteOpener(o.data, { pageCapture: true, durability: "normal" }),
    files: new MemFilesApi(),
    ...stateFilesOf(o.data),
    storage: bucket,
    peers: celldPeers({ store, node }),
    containers: o.containers,
    seedCell: o.migrateFrom ? cloudflareImport(o.migrateFrom) : undefined,
    network: o.network,
    ...(o.log ? { log: o.log } : {}),
  });
  const { runtime } = project;
  const ingress = ingressOf(runtime, o);
  const [peerHost, peerPort] = hostPort(o.internalListen ?? "127.0.0.1:0", "--internal-listen");
  // celld's log tier recruits this node as a follower: the segments it holds go to disk here.
  const followerDir = o.data ?? join(tmpdir(), `cellb-follower-${node}`);
  const follower = createLogFollower({ dir: followerDir, store, node });
  const followerGc = setInterval(() => void follower.gc().catch(() => {}), 600_000);
  followerGc.unref();
  const peer = await startCelldPeerServer({
    runtime,
    store,
    node,
    host: peerHost,
    port: peerPort,
    probe: (c) => bucket.probe(c),
    follower,
  });
  const addr = o.advertise ?? peer.addr;
  await bucket.advertise(addr);
  recoverer.start();
  if (fleetDurability) {
    leader = createLogLeader({ bucket, store, node });
    bucket.setShipper(leader.shipper);
    leader.start();
  }

  const toRequest = async (req: IncomingMessage, body?: Uint8Array) => {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers))
      if (typeof v === "string") headers.set(k, v);
      else if (Array.isArray(v)) for (const x of v) headers.append(k, x);
    return withClientAddress(
      new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
        method: req.method,
        headers,
        body: body as BodyInit | undefined,
      }),
      peerOf(req),
    );
  };
  let inFlight = 0;
  let drained: (() => void) | undefined;
  let leaving = false;
  const server: Server = createServer(async (req, res) => {
    inFlight++;
    res.once("close", () => {
      if (--inFlight === 0) drained?.();
    });
    let answer: Response;
    try {
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const chunks: Buffer[] = [];
      // Read whole: a stream the handler cancels unread can crash Node's adapter.
      if (hasBody) for await (const c of req) chunks.push(c as Buffer);
      // Its signal aborts when the client goes away first (workerd's `enable_request_signal`).
      answer = await ingress(
        withClientSignal(
          await toRequest(req, hasBody ? new Uint8Array(Buffer.concat(chunks)) : undefined),
          res,
        ),
      );
    } catch (e) {
      return failed(req, res, e, o);
    }
    // Leaving: answered, and the client told not to send more on this connection (workerd's
    // draining server), whatever the Worker's answer says.
    await sendAnswer(req, res, answer, leaving);
  });
  servesAsWorkerd(server);
  server.keepAliveTimeout = 65_000;
  const sockets = new Set<Socket>();
  server.on("connection", (s: Socket) => {
    sockets.add(s);
    s.once("close", () => sockets.delete(s));
  });
  const { WebSocketServer } = await import("ws");
  const wss = new WebSocketServer({ noServer: true });
  // Upgraded sockets hold server.close() open and closeAllConnections() does not reach them.
  const upgraded = new Set<Duplex>();
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    upgraded.add(socket);
    socket.once("close", () => upgraded.delete(socket));
    const fail = (status: number, body: string) =>
      socket.end(
        `HTTP/1.1 ${status} Error\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
      );
    if (String(req.headers.upgrade).toLowerCase() !== "websocket")
      return fail(400, "only WebSocket upgrades are served");
    const protocols = req.headers["sec-websocket-protocol"] as string | undefined;
    void bridgeUpgrade(
      wss,
      req,
      socket,
      head,
      async () =>
        runtime.fetch(
          withUpgrade(
            await toRequest(req),
            "websocket",
            protocols ? { "Sec-WebSocket-Protocol": protocols } : undefined,
          ),
        ),
      (e) => fail(500, String((e as Error)?.message ?? e)),
      fail,
    );
  });
  const [host, port] = hostPort(o.listen ?? "127.0.0.1:8080", "--listen");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const bound = (server.address() as { port: number }).port;
  let closing: Promise<void> | undefined;
  return {
    node,
    url: `http://${host.includes(":") ? `[${host}]` : host}:${bound}`,
    addr,
    runtime,
    unsupported: project.unsupported ?? [],
    warnings: project.warnings ?? [],
    close: () =>
      (closing ??= (async () => {
        // A graceful leave, as celld's hand-off: no new connections; requests in flight finish
        // (for at most the grace period); then the cells are released while the peer server
        // still answers, so a request routed here meanwhile is told to re-resolve the owner
        // (stale-owner) instead of finding no one; then the peer server stops.
        // A request a client sent on a kept-alive connection just before the leave began is still
        // on its way: the open connections stay a moment (http.Server's close() would drop the
        // idle ones at once, resetting it), and every answer meanwhile closes its connection.
        leaving = true;
        const listening = new Promise<void>((r) =>
          NetServer.prototype.close.call(server, () => r()),
        );
        if (sockets.size > 0)
          await new Promise((r) => setTimeout(r, Math.min(LINGER_MS, o.drainMs ?? 5_000)));
        // http.Server's own close(): drops the idle connections and stops its connection timer
        server.close();
        if (inFlight > 0)
          await new Promise<void>((r) => {
            drained = r;
            setTimeout(r, o.drainMs ?? 5_000).unref?.();
          });
        server.closeAllConnections?.();
        for (const c of wss.clients) c.terminate();
        for (const u of upgraded) u.destroy();
        await listening;
        // releases every owned cell (own.json → released) and deletes the node record
        // no more shipping; the session sealed once the bucket holds what it shipped
        await leader?.close();
        // telemetry writes into the bucket: flush it while the store is still open
        await flushTelemetry(otel);
        await runtime.close();
        recoverer.close();
        await peer.close();
        clearInterval(followerGc);
        await closeTelemetry(otel);
      })()),
  };
}

/**
 * A node of a workerd cluster (`format: "workerd"`): the project's objects in workerd's bucket
 * layout, requests for objects other nodes own (workerd's or CellB's) sent to them over workerd's
 * cluster port, and this node's objects served on its own.
 */
async function startWorkerdFleetNode(o: FleetNodeOptions): Promise<FleetNode> {
  if (!o.clusterKey) throw new Error("a workerd cluster needs its key (--cluster-key)");
  const node = o.node ?? randomBytes(16).toString("hex");
  const store = o.store ?? s3StoreOf(o);
  const scriptName = readWranglerConfig(o.dir).name ?? "worker";
  // With a data directory, the cells' SQLite files persist there, and so does the record of which
  // of them the bucket still vouches for: a restart keeps them instead of restoring each object.
  if (o.data) mkdirSync(o.data, { recursive: true });
  const bucket = workerdBucket(store, {
    node,
    leaseTtlMs: o.leaseTtlMs,
    scriptName,
    localCopies: o.data ? sqliteObjectStore(join(o.data, "__cellb-copies.sqlite")) : undefined,
  });
  const peers = workerdPeers(bucket, { key: o.clusterKey, scriptName });
  const otel = nodeTelemetry(o, node, store);
  const project = await loadNodeProject(o.dir, {
    telemetry: otel?.telemetry,
    // "normal": the bucket replaces a cell's file whenever this node takes the cell, and a local
    // copy is vouched for only after its close checkpointed (and synced) it.
    openSql: nodeSqliteOpener(o.data, { pageCapture: true, durability: "normal" }),
    files: new MemFilesApi(),
    ...stateFilesOf(o.data),
    storage: bucket,
    peers,
    containers: o.containers,
    seedCell: o.migrateFrom ? cloudflareImport(o.migrateFrom) : undefined,
    network: o.network,
    ...(o.log ? { log: o.log } : {}),
  });
  const { runtime } = project;
  const ingress = ingressOf(runtime, o);
  const [peerHost, peerPort] = hostPort(o.internalListen ?? "127.0.0.1:0", "--internal-listen");
  const cluster = await startWorkerdClusterPort(runtime, bucket, {
    key: o.clusterKey,
    host: peerHost,
    port: peerPort,
    advertise: o.advertise,
    scriptName,
  });
  const served = await serveRuntime(runtime, ingress, o);
  let closing: Promise<void> | undefined;
  return {
    node,
    url: served.url,
    addr: o.advertise ?? cluster.address,
    runtime,
    unsupported: project.unsupported ?? [],
    warnings: project.warnings ?? [],
    close: () =>
      (closing ??= (async () => {
        await served.close();
        await flushTelemetry(otel);
        // releases every owned object while the cluster port still answers (moved)
        await runtime.close();
        await cluster.close();
        peers.close();
        await closeTelemetry(otel);
      })()),
  };
}

const flushTelemetry = (t: CreatedTelemetry | undefined) =>
  t?.flush().catch((e) => console.warn(`telemetry: ${(e as Error)?.message ?? e}`));

const closeTelemetry = (t: CreatedTelemetry | undefined) =>
  t?.close().catch((e) => console.warn(`telemetry: ${(e as Error)?.message ?? e}`));

/** The TCP peer of a request, for workerd serve's `request.cf.clientIp`. */
const peerOf = (req: IncomingMessage) => ({
  address: req.socket.remoteAddress,
  port: req.socket.remotePort,
  family: req.socket.remoteFamily,
});

/**
 * A request the node could not hand to its Worker (its URL, the migration's wake route): logged,
 * and answered as workerd answers an exception, with a bare 500 that closes the connection.
 */
function failed(req: IncomingMessage, res: ServerResponse, e: unknown, o: FleetNodeOptions) {
  (o.log ?? console.error)(`cellb serve: ${req.method} ${req.url}: ${(e as Error)?.stack ?? e}`);
  sendInternalError(req, res);
}

/** The node's requests: the migration's wake route when migrating, then the Worker. */
function ingressOf(runtime: CellRuntime, o: FleetNodeOptions) {
  const token = o.migrateFrom?.token;
  if (!token) return (req: Request) => runtime.fetch(req);
  return (req: Request) => cloudflareWakeRoute(req, runtime, token) ?? runtime.fetch(req);
}

/** The public listener of a workerd-format node: requests and WebSocket upgrades to the runtime. */
async function serveRuntime(
  runtime: CellRuntime,
  ingress: (req: Request) => Promise<Response>,
  o: FleetNodeOptions,
) {
  const server = createServer(async (req, res) => {
    let answer: Response;
    try {
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const chunks: Buffer[] = [];
      if (hasBody) for await (const c of req) chunks.push(c as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers))
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v)) for (const x of v) headers.append(k, x);
      // Its signal aborts when the client goes away first (workerd's `enable_request_signal`).
      answer = await ingress(
        withClientSignal(
          withClientAddress(
            new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
              method: req.method,
              headers,
              body: hasBody ? new Uint8Array(Buffer.concat(chunks)) : undefined,
            }),
            peerOf(req),
          ),
          res,
        ),
      );
    } catch (e) {
      return failed(req, res, e, o);
    }
    await sendAnswer(req, res, answer);
  });
  servesAsWorkerd(server);
  const { WebSocketServer } = await import("ws");
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const fail = (status: number, body: string) =>
      socket.end(
        `HTTP/1.1 ${status} Error\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
      );
    const protocols = req.headers["sec-websocket-protocol"] as string | undefined;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    void bridgeUpgrade(
      wss,
      req,
      socket,
      head,
      async () =>
        runtime.fetch(
          withUpgrade(
            withClientAddress(
              new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
                headers,
              }),
              peerOf(req),
            ),
            "websocket",
            protocols ? { "Sec-WebSocket-Protocol": protocols } : undefined,
          ),
        ),
      (e) => fail(500, String((e as Error)?.message ?? e)),
      fail,
    );
  });
  const [host, port] = hostPort(o.listen ?? "127.0.0.1:8080", "--listen");
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const bound = (server.address() as { port: number }).port;
  return {
    url: `http://${host.includes(":") ? `[${host}]` : host}:${bound}`,
    close: () =>
      new Promise<void>((r) => {
        for (const c of wss.clients) c.terminate();
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

export interface ServeArgs {
  dir: string;
  bucket: { name: string; prefix: string };
  endpoint?: string;
  region: string;
  listen: string;
  internalListen?: string;
  advertise?: string;
  node?: string;
  leaseTtlMs?: number;
  data?: string;
  durability?: "fleet" | "bucket";
  /** `--containers MODULE` (CELLB_CONTAINERS): a module whose default export makes the engine. */
  containers?: string;
  /**
   * `--format workerd|celld`: a node of a workerd cluster, or of a celld fleet (deprecated).
   * Default: the bucket's (startFleetNode), else CELLB_STORAGE_FORMAT, else workerd's.
   */
  format?: "celld" | "workerd";
  /** `--cluster-key` (WORKERD_CLUSTER_KEY): the workerd cluster's key. */
  clusterKey?: string;
  /** `--migrate-from URL` (CELLB_MIGRATE_WORKER_URL), with WORKER_MIGRATOR_TOKEN. */
  migrateFrom?: { workerUrl: string; token: string };
  telemetry?: TelemetrySettings;
  /** `--allow-private-network`: the Worker may reach private and loopback addresses too. */
  network?: NetworkOptions;
}

/**
 * `cellb serve [PROJECT] --bucket s3://NAME[/PREFIX] [--endpoint URL] [--region R]
 * [--listen IP:PORT] [--internal-listen IP:PORT] [--advertise ADDR:PORT] [--node NAME]
 * [--lease-ttl MS] [--data DIR] [--format workerd|celld] [--cluster-key KEY]`, with workerd's
 * and celld's environment variables as defaults (WORKERD_CLUSTER_BUCKET or CELLD_BUCKET,
 * WORKERD_CLUSTER_KEY, S3_ENDPOINT or AWS_ENDPOINT_URL, AWS_REGION / AWS_DEFAULT_REGION). Without
 * `--format` the node takes the bucket's when it starts.
 */
export function parseServeArgs(args: string[], env: Record<string, string | undefined>): ServeArgs {
  const flags: Record<string, string> = {};
  const names = [
    "bucket",
    "endpoint",
    "region",
    "listen",
    "internal-listen",
    "advertise",
    "node",
    "lease-ttl",
    "data",
    "durability",
    "containers",
    "format",
    "cluster-key",
    "migrate-from",
  ];
  let dir: string | undefined;
  let allowPrivateNetwork = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--allow-private-network") allowPrivateNetwork = true;
    else if (a.startsWith("--")) {
      const [k, inline] = a.slice(2).split(/=(.*)/s, 2);
      if (!names.includes(k)) throw new Error(`unknown option --${k}`);
      const v = inline ?? args[++i];
      if (v === undefined) throw new Error(`--${k} needs a value`);
      flags[k] = v;
    } else if (dir === undefined) dir = a;
    else throw new Error("one project directory only");
  }
  const format = flags.format;
  if (format !== undefined && format !== "celld" && format !== "workerd")
    throw new Error(`--format must be celld or workerd, got ${JSON.stringify(format)}`);
  const workerd = format === "workerd";
  const celld = format === "celld";
  // Each format's variables; without --format, workerd's first (the bucket tells the format).
  const url =
    flags.bucket ??
    (workerd
      ? env.WORKERD_CLUSTER_BUCKET
      : celld
        ? env.CELLD_BUCKET
        : (env.WORKERD_CLUSTER_BUCKET ?? env.CELLD_BUCKET));
  if (!url)
    throw new Error(
      `--bucket s3://NAME[/PREFIX] (or ${workerd ? "WORKERD_CLUSTER_BUCKET" : celld ? "CELLD_BUCKET" : "WORKERD_CLUSTER_BUCKET or CELLD_BUCKET"}) is required`,
    );
  const m = /^(?:([a-z0-9]+):\/\/)?([^/]+)(?:\/(.*))?$/.exec(url);
  if (!m || (m[1] && m[1] !== "s3"))
    throw new Error(`cellb serve supports s3:// buckets only, got ${JSON.stringify(url)}`);
  const out: ServeArgs = {
    dir: dir ?? ".",
    bucket: { name: m[2], prefix: (m[3] ?? "").replace(/\/+$/, "") },
    endpoint: flags.endpoint ?? env.S3_ENDPOINT ?? (celld ? undefined : env.AWS_ENDPOINT_URL),
    region: flags.region ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "us-east-1",
    listen: flags.listen ?? "127.0.0.1:8080",
  };
  if (flags["internal-listen"]) out.internalListen = flags["internal-listen"];
  if (flags.advertise) out.advertise = flags.advertise;
  if (flags.node) out.node = flags.node;
  if (flags["lease-ttl"]) out.leaseTtlMs = Number(flags["lease-ttl"]);
  if (flags.data) out.data = flags.data;
  const durability = flags.durability ?? env.CELLD_DURABILITY;
  if (durability !== undefined) {
    if (durability !== "fleet" && durability !== "bucket")
      throw new Error(`--durability must be fleet or bucket, got ${JSON.stringify(durability)}`);
    out.durability = durability;
  }
  if (format) out.format = format;
  if (!celld) {
    // workerd's cluster key: required with --format workerd; without --format, a bucket that
    // turns out to hold a workerd cluster (or nothing yet) needs it when the node starts.
    const key = flags["cluster-key"] ?? env.WORKERD_CLUSTER_KEY;
    if ((workerd || key !== undefined) && (!key || key.length < 32))
      throw new Error(
        `${workerd ? "--format workerd needs " : ""}--cluster-key (or WORKERD_CLUSTER_KEY), 32 bytes or more`,
      );
    if (key) out.clusterKey = key;
  }
  const containers = flags.containers ?? env.CELLB_CONTAINERS;
  if (containers) out.containers = containers;
  const migrateFrom = flags["migrate-from"] ?? env.CELLB_MIGRATE_WORKER_URL;
  if (migrateFrom) {
    const token = env.WORKER_MIGRATOR_TOKEN;
    if (!token)
      throw new Error(
        "--migrate-from needs WORKER_MIGRATOR_TOKEN, the value set on the Cloudflare Worker",
      );
    out.migrateFrom = { workerUrl: migrateFrom, token };
  }
  // cellb serve has no --experimental: WORKERD_OTEL=1 is always allowed
  const telemetry = telemetryFromEnvironment(env);
  if (telemetry.kind !== "off") out.telemetry = telemetry;
  if (allowPrivateNetwork) out.network = PRIVATE_NETWORK;
  if (out.endpoint === undefined) delete out.endpoint;
  return out;
}

/**
 * The container engine of `--containers MODULE`: the module's default export, an engine or a
 * function (async or not) that makes one. A path (relative to `cwd`) or a package name.
 */
export async function loadContainerEngine(
  spec: string,
  cwd = process.cwd(),
): Promise<ContainerEngine> {
  const url =
    spec.startsWith(".") || isAbsolute(spec) ? pathToFileURL(resolve(cwd, spec)).href : spec;
  const m = (await import(url)) as { default?: unknown };
  const made = typeof m.default === "function" ? await (m.default as () => unknown)() : m.default;
  const engine = made as ContainerEngine | undefined;
  if (!engine || typeof engine.start !== "function" || typeof engine.close !== "function")
    throw new Error(
      `--containers ${spec}: its default export must be a container engine or a function that makes one`,
    );
  return engine;
}
