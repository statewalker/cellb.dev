/**
 * Worker code's internet service on Node (core/network.ts): host names resolve through the
 * system resolver, and every connection Node's fetch and WebSocket client make for Worker code (a
 * redirect's too) goes through an undici dispatcher of its own whose connector checks the address
 * it dials, after DNS, as workerd's `connect_allowed` does (kj-hyper/client.rs). The connector
 * dials the address it checked, so a name cannot resolve to another address between the check and
 * the connection.
 */
import { lookup } from "node:dns/promises";
import { isIP, connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import {
  guardedFetch,
  hostFetch,
  type NetworkOptions,
  NetworkRefusedError,
  PeerFilter,
  type WorkerNetwork,
} from "../core/network.js";
import { workersFetch } from "../ws/workers-fetch.js";

type Connector = (
  opts: { hostname: string; port?: string | number; protocol: string; servername?: string | null },
  cb: (err: Error | null, socket?: Socket) => void,
) => void;

/** Node's own undici `Agent` class (the one its fetch and WebSocket take as `dispatcher`). */
function undiciAgent(): (new (opts: { connect: Connector }) => object) | undefined {
  void globalThis.WebSocket; // loads Node's undici, which installs its global dispatcher
  const dispatcher = (globalThis as Record<symbol, unknown>)[
    Symbol.for("undici.globalDispatcher.1")
  ] as { constructor?: new (opts: { connect: Connector }) => object } | undefined;
  return dispatcher?.constructor;
}

const resolve = async (hostname: string) =>
  isIP(hostname)
    ? [hostname]
    : (await lookup(hostname, { all: true, verbatim: true })).map((a) => a.address);

const networks = new Map<string, WorkerNetwork>();

/** The internet service of `options` on Node (one per distinct options, shared). */
export function nodeWorkerNetwork(options?: NetworkOptions): WorkerNetwork {
  const key = JSON.stringify(options ?? {});
  const known = networks.get(key);
  if (known) return known;
  const filter = new PeerFilter(options);
  const Agent = undiciAgent();
  const connect: Connector = (opts, cb) => {
    const hostname = opts.hostname.replace(/^\[|\]$/g, "");
    const tls = opts.protocol === "https:" || opts.protocol === "wss:";
    const port = Number(opts.port) || (tls ? 443 : 80);
    resolve(hostname).then(
      (addresses) => {
        // workerd dials only the addresses the filter allows (IPv4 first).
        const allowed = addresses
          .filter((a) => filter.allows(a))
          .sort((a, b) => Number(isIP(a) === 6) - Number(isIP(b) === 6));
        if (!allowed.length) return cb(new NetworkRefusedError(hostname, port));
        const host = allowed[0];
        const socket: Socket = tls
          ? tlsConnect({
              host,
              port,
              servername: isIP(hostname) ? undefined : (opts.servername ?? hostname),
              ALPNProtocols: ["http/1.1"],
            })
          : netConnect({ host, port });
        socket.setNoDelay(true);
        const onError = (err: Error) => cb(err);
        socket.once("error", onError);
        socket.once(tls ? "secureConnect" : "connect", () => {
          socket.off("error", onError);
          cb(null, socket);
        });
      },
      (err: Error) => cb(err),
    );
  };
  const dispatcher = Agent ? new Agent({ connect }) : undefined;
  const network: WorkerNetwork = {
    filter,
    resolve,
    ...(dispatcher ? { fetchInit: { dispatcher }, webSocketInit: { dispatcher } } : {}),
  };
  networks.set(key, network);
  return network;
}

/**
 * Worker code's global `fetch` on Node: Node's own, within `options` (default: public addresses),
 * with workerd's headers and responses (statewalker/cellb.dev#530).
 */
export function nodeWorkerFetch(options?: NetworkOptions): typeof fetch {
  return workersFetch(guardedFetch(hostFetch, nodeWorkerNetwork(options)));
}
