/**
 * The `cloudflare:sockets` module for Worker code run by cellb. cellb opens no raw TCP sockets
 * from Worker code: `connect()` to an address the internet service refuses (by default loopback
 * and private addresses, core/network.ts) gives the socket workerd gives, whose `opened` and
 * `closed` reject with workerd's error; to any other address `connect()` throws.
 */
import { type GlobalScopeState, refuseAtGlobalScope } from "../core/io-context.js";
import {
  CONNECT_REFUSED,
  knownAddresses,
  type WorkerNetwork,
  workerNetwork,
} from "../core/network.js";

/** Where a realm's hosts put the internet service of the Worker code it runs (a browser worker). */
export const REALM_NETWORK = Symbol.for("cellb.workerNetwork");

/** Where they put the socket flags of that Worker code (`SocketFlags`, from its project's). */
export const REALM_SOCKET_FLAGS = Symbol.for("cellb.workerSocketFlags");

/** A project's flags for `connect()`'s sockets (wrangler.ts `socketFlagsOf`). */
export interface SocketFlags {
  /** udp_ingress (on from 2026-12-16): a socket gives `protocol` ("tcp"), as workerd's. */
  udpIngress: boolean;
}

/** A new project's (the pinned release's date, no flags). */
export const NEW_PROJECT_SOCKET_FLAGS: SocketFlags = { udpIngress: true };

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

/**
 * Whether `connect()`'s address names port 80 or 443 (workerd's `isDefaultFetchPort`): a string's
 * port read as an URL's (`fake://<address>`, so `080` is 80), else the object's `port`.
 */
function isDefaultFetchPort(address: Address): boolean {
  let port: number;
  if (typeof address === "object" && address !== null) port = Number(address.port);
  else
    try {
      port = Number(new URL(`fake://${String(address)}`).port);
    } catch {
      return false;
    }
  return port === 80 || port === 443;
}

/** workerd's error for a refused `connect()`, which to port 80 or 443 suggests fetch(). */
const refusedMessage = (fetchPort: boolean) =>
  fetchPort
    ? `${CONNECT_REFUSED}. It looks like you might be trying to connect to a HTTP-based service — consider using fetch instead`
    : CONNECT_REFUSED;

const OWN = Symbol("cellb.refusedSocket");

/** workerd's `Socket` as a refused `connect()` gives it: its members (`socketClass`). */
export interface RefusedSocket {
  readonly readable: ReadableStream;
  readonly writable: WritableStream;
  readonly closed: Promise<never>;
  readonly opened: Promise<never>;
  readonly upgraded: boolean;
  readonly secureTransport: string;
  /** With udp_ingress only: always "tcp". */
  readonly protocol?: string;
  close(): Promise<void>;
  startTls(): never;
}

/**
 * workerd's `Socket` for an address its internet service refuses: `opened` and `closed` reject
 * with workerd's error and its streams are errored. Its members are its prototype's, as workerd's,
 * and with `udpIngress` that prototype has `protocol` too (workerd's `isUdpIngressEnabled`; the
 * `protocol` option is ignored without udp_egress, so it is always "tcp").
 */
function socketClass(udpIngress: boolean): new (own?: unknown, message?: string) => RefusedSocket {
  class Socket {
    #opened: Promise<never>;
    #closed: Promise<never>;
    #readable: ReadableStream;
    #writable: WritableStream;

    constructor(own?: unknown, message = CONNECT_REFUSED) {
      if (own !== OWN) throw new TypeError("Illegal constructor");
      const error = () => new Error(message);
      this.#opened = Promise.reject(error());
      this.#closed = Promise.reject(error());
      this.#opened.catch(() => {});
      this.#closed.catch(() => {});
      this.#readable = new ReadableStream({
        start(c) {
          c.error(error());
        },
      });
      this.#writable = new WritableStream({
        start(c) {
          c.error(new Error(`jsg.Error: ${message}`));
        },
      });
    }

    get readable(): ReadableStream {
      return this.#readable;
    }

    get writable(): WritableStream {
      return this.#writable;
    }

    get closed(): Promise<never> {
      return this.#closed;
    }

    get opened(): Promise<never> {
      return this.#opened;
    }

    get upgraded(): boolean {
      return false;
    }

    get secureTransport(): string {
      return "off";
    }

    async close(): Promise<void> {}

    startTls(): never {
      throw new Error(CONNECT_REFUSED);
    }
  }
  if (udpIngress)
    Object.defineProperty(Socket.prototype, "protocol", {
      get: () => "tcp",
      configurable: true,
    });
  // Worker code reads it (`constructor.name`): kept under a host's minifier.
  Object.defineProperty(Socket, "name", { value: "Socket" });
  return Socket;
}

const socketClasses = [socketClass(false), socketClass(true)] as const;

/**
 * A socket that never opens: workerd's for an address its internet service refuses, its error
 * workerd's for `address`'s port.
 */
function refusedSocket(flags: SocketFlags, address: Address): RefusedSocket {
  return new socketClasses[flags.udpIngress ? 1 : 0](
    OWN,
    refusedMessage(isDefaultFetchPort(address)),
  );
}

/**
 * `connect()` of Worker code whose internet service is `network`, of a project with `flags`:
 * while `scope`'s Worker runs at global scope, it throws workerd's error before it reads its
 * arguments (`IoContext::current()` comes first in workerd's `connectImpl`).
 */
export function connectWithin(
  network: WorkerNetwork,
  flags: SocketFlags = NEW_PROJECT_SOCKET_FLAGS,
  scope?: GlobalScopeState,
) {
  return function connect(address: Address, _options?: unknown): RefusedSocket {
    refuseAtGlobalScope(scope);
    const host = hostnameOf(address);
    const known = host === undefined ? undefined : knownAddresses(host);
    if (known && !known.some((a) => network.filter.allows(a))) return refusedSocket(flags, address);
    throw new Error("cloudflare:sockets is not supported by cellb");
  };
}

const defaultNetwork = workerNetwork();

/**
 * `connect()` of this realm's Worker code: the network and socket flags its host set, else public
 * addresses only and a new project's flags; refused while the realm's Worker
 * (`globalThis.__cellsProjectScope`, worker-scope.ts) runs at global scope.
 */
export function connect(address: Address, options?: unknown): RefusedSocket {
  const realm = globalThis as Record<symbol, unknown> & { __cellsProjectScope?: GlobalScopeState };
  const network = realm[REALM_NETWORK] as WorkerNetwork | undefined;
  const flags = realm[REALM_SOCKET_FLAGS] as SocketFlags | undefined;
  return connectWithin(
    network ?? defaultNetwork,
    flags,
    realm.__cellsProjectScope,
  )(address, options);
}
