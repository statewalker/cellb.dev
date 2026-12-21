/**
 * The `cloudflare:sockets` module for Worker code run by cellb. cellb opens no raw TCP sockets
 * from Worker code: `connect()` to an address the internet service refuses (by default loopback
 * and private addresses, core/network.ts) gives the socket workerd gives, whose `opened` and
 * `closed` reject with workerd's error; to any other address `connect()` throws.
 */
import {
  CONNECT_REFUSED,
  knownAddresses,
  type WorkerNetwork,
  workerNetwork,
} from "../core/network.js";

/** Where a realm's hosts put the internet service of the Worker code it runs (a browser worker). */
export const REALM_NETWORK = Symbol.for("cellb.workerNetwork");

type Address = string | { hostname?: unknown; port?: unknown };

/** The host name of `connect()`'s address ("host:port", "[v6]:port", or `{ hostname, port }`). */
function hostnameOf(address: Address): string | undefined {
  if (typeof address === "object" && address !== null)
    return typeof address.hostname === "string" ? address.hostname : undefined;
  const s = String(address);
  const v6 = /^\[([^\]]*)\](?::\d*)?$/.exec(s);
  if (v6) return v6[1];
  const i = s.lastIndexOf(":");
  return i < 0 ? s : s.slice(0, i);
}

/** A socket that never opens: workerd's for an address its internet service refuses. */
function refusedSocket() {
  const error = () => new Error(CONNECT_REFUSED);
  const opened = Promise.reject(error());
  const closed = Promise.reject(error());
  opened.catch(() => {});
  closed.catch(() => {});
  return {
    opened,
    closed,
    upgraded: false,
    secureTransport: "off",
    readable: new ReadableStream({
      start(c) {
        c.error(error());
      },
    }),
    writable: new WritableStream({
      start(c) {
        c.error(new Error(`jsg.Error: ${CONNECT_REFUSED}`));
      },
    }),
    close: async () => {},
    startTls: () => {
      throw error();
    },
  };
}

/** `connect()` of Worker code whose internet service is `network`. */
export function connectWithin(network: WorkerNetwork) {
  return function connect(address: Address, _options?: unknown) {
    const host = hostnameOf(address);
    const known = host === undefined ? undefined : knownAddresses(host);
    if (known && !known.some((a) => network.filter.allows(a))) return refusedSocket();
    throw new Error("cloudflare:sockets is not supported by cellb");
  };
}

const defaultConnect = connectWithin(workerNetwork());

/** `connect()` of this realm's Worker code (the network its host set, else public addresses only). */
export function connect(address: Address, options?: unknown) {
  const network = (globalThis as Record<symbol, WorkerNetwork | undefined>)[REALM_NETWORK];
  return network ? connectWithin(network)(address, options) : defaultConnect(address, options);
}
