/**
 * `request.cf` as `workerd serve` gives an inbound request (listen/mod.rs's `peer_cf_blob`):
 * `{ clientIp }`, the TCP peer's socket address as Rust prints a `SocketAddr`, port included:
 * `127.0.0.1:52144`, `[::1]:52144`, `[::ffff:127.0.0.1]:52144` from a dual-stack listener.
 * Forwarding headers (`X-Forwarded-For`, `CF-Connecting-IP`) change nothing.
 */

/** The peer of a connection, as Node's `socket.remoteAddress` / `remotePort` give it. */
export interface ClientAddress {
  address: string;
  port: number;
  /** `"IPv4"` or `"IPv6"` (Node's `remoteFamily`); without it, a `:` in the address is IPv6. */
  family?: string;
}

/** The peer's socket address as workerd serve's `cf.clientIp` spells it. */
export function clientIpOf(peer: ClientAddress): string {
  const v6 = peer.family
    ? peer.family === "IPv6" || peer.family === "6"
    : peer.address.includes(":");
  return v6 ? `[${peer.address}]:${peer.port}` : `${peer.address}:${peer.port}`;
}

/**
 * The address a request handed to the runtime with no peer stands for: the local host, on no
 * port of its own (in-process requests, a browser page's requests to its own runtime).
 */
export const LOCAL_CLIENT_IP = "127.0.0.1:0";

/**
 * `req` with workerd serve's `cf` of a request from `peer`, for a server that hands its
 * requests to a runtime (`cellb serve` does). Without a peer (the socket is gone) the request
 * is left as it is, and the runtime gives it the local host's stand-in.
 */
export function withClientAddress<R extends Request>(
  req: R,
  peer: Partial<ClientAddress> | undefined,
): R {
  if (!peer?.address || peer.port === undefined) return req;
  const cf = { clientIp: clientIpOf(peer as ClientAddress) };
  Object.defineProperty(req, "cf", { value: cf, enumerable: true, configurable: true });
  return req;
}
