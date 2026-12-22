/**
 * Which addresses Worker code may reach with its global `fetch()`, `connect()` and
 * `new WebSocket(url)`: workerd's `network` service filter (server/services/network.rs,
 * `PeerFilter`), whose default internet service allows `["public"]` only. `workerd serve` with a
 * wrangler configuration builds exactly that service, so a Worker's fetch to 127.0.0.1 or
 * 10.0.0.5 fails there ("Network connection failed: connecting to 127.0.0.1:8080 is not
 * allowed"); a config.capnp opens private addresses with `network = (allow = ["public",
 * "private"])`. CellB does the same: `NetworkOptions` is the host's (loadProject, the hosts,
 * `cellb serve --allow-private-network`), never the project's configuration.
 *
 * Bindings and CellB's own traffic (service bindings, Durable Object stubs, peers, the bucket, the
 * AI and browser endpoints the host names) are not the internet service and are not filtered, as
 * workerd's named services are not.
 */

import { hostGet } from "../ws/fetch-text.js";

/** The internet service Worker code reaches: workerd's `Network` (`allow`, `deny`). */
export interface NetworkOptions {
  /**
   * Rules an address must match: "public", "private" (RFC 1918, RFC 4193, RFC 6598, link-local,
   * and "local"), "local" (loopback, 0.0.0.0, ::), "network" (all but "local"), or a CIDR.
   * Default `["public"]`, as workerd's.
   */
  allow?: string[];
  /** Rules that refuse an address an allow rule no more specific matches ("private", "local", CIDRs). */
  deny?: string[];
}

/**
 * On the Fetcher a host gives loaded code as its default `globalOutbound`: the network options it
 * stands for, so a host bundling the code itself gives its `WebSocket` the same service.
 */
export const NETWORK_OPTIONS = Symbol.for("cellb.networkOptions");

/** The opt-in to private (and loopback) addresses: workerd's `allow = ["public", "private"]`. */
export const PRIVATE_NETWORK: NetworkOptions = { allow: ["public", "private"] };

type Range = { bytes: Uint8Array; bits: number };

/** An IP literal's bytes (4 or 16), or undefined. Brackets of an URL's IPv6 host are accepted. */
export function ipBytes(text: string): Uint8Array | undefined {
  let s = text.replace(/^\[|\]$/g, "");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) {
    const parts = s.split(".").map(Number);
    return parts.every((p) => p <= 255) ? new Uint8Array(parts) : undefined;
  }
  if (!s.includes(":") || !/^[0-9a-fA-F:.]+$/.test(s)) return undefined;
  // A dotted IPv4 tail (::ffff:1.2.3.4) as its two groups.
  const v4 = /(\d{1,3}(\.\d{1,3}){3})$/.exec(s);
  if (v4) {
    const b = ipBytes(v4[1]);
    if (!b || !s.slice(0, v4.index).endsWith(":")) return undefined;
    s = `${s.slice(0, v4.index)}${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const words = (h: string) => (h === "" ? [] : h.split(":"));
  const left = words(halves[0]);
  const right = halves.length === 2 ? words(halves[1]) : [];
  if ([...left, ...right].some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))) return undefined;
  const count = left.length + right.length;
  if (halves.length === 1 ? count !== 8 : count > 7) return undefined;
  const all = [
    ...left.map((g) => Number.parseInt(g, 16)),
    ...Array(8 - count).fill(0),
    ...right.map((g) => Number.parseInt(g, 16)),
  ];
  const out = new Uint8Array(16);
  all.forEach((w, i) => {
    out[2 * i] = w >> 8;
    out[2 * i + 1] = w & 0xff;
  });
  return out;
}

function cidr(pattern: string): Range {
  const [addr, len, ...rest] = pattern.split("/");
  const bytes = ipBytes(addr);
  const bits = len === undefined ? undefined : Number(len);
  if (
    !bytes ||
    rest.length ||
    bits === undefined ||
    !Number.isInteger(bits) ||
    bits < 0 ||
    bits > bytes.length * 8
  )
    throw new Error(`invalid CIDR: ${pattern}`);
  return { bytes, bits };
}

function contains(range: Range, address: Uint8Array): boolean {
  if (range.bytes.length !== address.length) return false;
  for (let bit = 0; bit < range.bits; bit++) {
    const mask = 0x80 >> (bit % 8);
    if ((range.bytes[bit >> 3] & mask) !== (address[bit >> 3] & mask)) return false;
  }
  return true;
}

/** An IPv4-mapped IPv6 address as IPv4 (Rust's `to_canonical`), else the address. */
function canonical(address: Uint8Array): Uint8Array {
  if (address.length !== 16) return address;
  for (let i = 0; i < 10; i++) if (address[i] !== 0) return address;
  if (address[10] !== 0xff || address[11] !== 0xff) return address;
  return address.slice(12);
}

const covers = (range: Range, address: Uint8Array) =>
  contains(range, address) || contains(range, canonical(address));

/** localhost, and 0.0.0.0 / ::, which connect to localhost on many systems. */
const LOCAL = ["127.0.0.0/8", "::1/128", "0.0.0.0/32", "::/128"];
/** RFC1918 and RFC4193 private networks, RFC6598 shared address space, link-local ranges. */
const PRIVATE = [
  "10.0.0.0/8",
  "100.64.0.0/10",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "fc00::/7",
  "fe80::/10",
];
/** Reserved for other protocols: neither "public", "private", "network" nor "local". */
const RESERVED = [
  "192.0.0.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "255.255.255.255/32",
  "2001::/23",
  "ff00::/8",
];

/** workerd's `PeerFilter`: an address is allowed when an allow rule covers it and no deny rule at least as specific does. */
export class PeerFilter {
  readonly #allowPublic: boolean;
  readonly #allowNetwork: boolean;
  readonly #allow: Range[] = [];
  readonly #deny: Range[] = [];
  readonly #local = LOCAL.map(cidr);
  readonly #private = PRIVATE.map(cidr);
  readonly #reserved = RESERVED.map(cidr);

  constructor(options: NetworkOptions = {}) {
    let allowPublic = false;
    let allowNetwork = false;
    for (const rule of options.allow ?? ["public"]) {
      if (rule === "local") this.#allow.push(...this.#local);
      else if (rule === "network") allowNetwork = true;
      else if (rule === "private") this.#allow.push(...this.#private, ...this.#local);
      else if (rule === "public") allowPublic = true;
      else if (rule === "unix" || rule === "unix-abstract") continue;
      else this.#allow.push(cidr(rule));
    }
    for (const rule of options.deny ?? []) {
      if (rule === "local") this.#deny.push(...this.#local);
      else if (rule === "network") throw new Error("don't deny 'network', allow 'local' instead");
      else if (rule === "private") this.#deny.push(...this.#private);
      else if (rule === "public") throw new Error("don't deny 'public', allow 'private' instead");
      else if (rule === "unix" || rule === "unix-abstract") continue;
      else this.#deny.push(cidr(rule));
    }
    this.#allowPublic = allowPublic;
    this.#allowNetwork = allowNetwork;
  }

  /** Whether an IP address (text) may be connected to; anything that is no IP literal is refused. */
  allows(address: string): boolean {
    const bytes = ipBytes(address);
    if (!bytes) return false;
    const any = (ranges: Range[]) => ranges.some((r) => covers(r, bytes));
    let allowed = false;
    let specificity = 0;
    if (this.#allowPublic && !any(this.#private) && !any(this.#local) && !any(this.#reserved))
      allowed = true;
    if (this.#allowNetwork && !any(this.#local) && !any(this.#reserved)) allowed = true;
    for (const range of this.#allow)
      if (covers(range, bytes)) {
        specificity = Math.max(specificity, range.bits);
        allowed = true;
      }
    return allowed && !this.#deny.some((r) => covers(r, bytes) && r.bits >= specificity);
  }
}

/**
 * The addresses a host name stands for without asking DNS: an IP literal itself, and
 * `localhost` (and `*.localhost`, which browsers and systemd resolve to loopback). Undefined: a
 * name only a resolver knows.
 */
export function knownAddresses(hostname: string): string[] | undefined {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (ipBytes(host)) return [host];
  if (host === "localhost" || host.endsWith(".localhost")) return ["127.0.0.1", "::1"];
  return undefined;
}

/** The port an URL connects to (its own, else its scheme's). */
export function portOf(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80;
}

/** The host as workerd's message names it: no IPv6 brackets. */
export const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, "");

/** What a refused `fetch()` rejects with on workerd. */
export function fetchRefused(host: string, port: number): Error {
  return new Error(`Network connection failed: connecting to ${host}:${port} is not allowed`);
}

/** workerd's opaque internal error (a refused WebSocket upgrade), with a reference of its form. */
export function internalError(): Error {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  let ref = "";
  for (let i = 0; i < 24; i++) ref += alphabet[Math.floor(Math.random() * alphabet.length)];
  return new Error(`internal error; reference = ${ref}`);
}

/** What `connect()` to a refused address gives on workerd (`opened` and `closed` reject with it). */
export const CONNECT_REFUSED = "proxy request failed, cannot connect to the specified address";

/** Marks the failure of a connection the filter refused, as the cause of a host's error. */
export class NetworkRefusedError extends Error {
  readonly host: string;
  readonly port: number;
  constructor(host: string, port: number) {
    super(`connecting to ${host}:${port} is not allowed`);
    this.name = "NetworkRefusedError";
    this.host = host;
    this.port = port;
  }
}

/** The internet service of one host: the filter, and how host names resolve there. */
export interface WorkerNetwork {
  filter: PeerFilter;
  /** Every address a host name resolves to (Node: the system resolver); absent: names are not checked. */
  resolve?(hostname: string): Promise<string[]>;
  /** Options for the host's fetch (Node: an undici dispatcher that checks every connection it makes). */
  fetchInit?: Record<string, unknown>;
  /** Options for the host's WebSocket client (Node: `{ dispatcher }`), merged with `protocols`. */
  webSocketInit?: Record<string, unknown>;
}

/** The internet service of `options` with no resolver: literal IPs and `localhost` only (a browser tab). */
export function workerNetwork(options?: NetworkOptions): WorkerNetwork {
  return { filter: new PeerFilter(options) };
}

/**
 * Whether `url` is refused: every address it names is outside the filter. A name the host
 * cannot resolve here passes, for the host's own client to fail as it does.
 */
export async function refusedUrl(network: WorkerNetwork, url: URL): Promise<boolean> {
  const addresses = await addressesOf(network, url.hostname);
  return (
    addresses !== undefined &&
    addresses.length > 0 &&
    !addresses.some((a) => network.filter.allows(a))
  );
}

async function addressesOf(network: WorkerNetwork, hostname: string) {
  const known = knownAddresses(hostname);
  if (known || !network.resolve) return known;
  try {
    return await network.resolve(hostname.replace(/^\[|\]$/g, ""));
  } catch {
    return undefined; // the host's client reports its own resolution error
  }
}

/** Whether `url` is refused, from what is known without a resolver. */
export function refusedUrlNow(network: WorkerNetwork, url: URL): boolean {
  const addresses = knownAddresses(url.hostname);
  return addresses !== undefined && !addresses.some((a) => network.filter.allows(a));
}

/** Whether headers ask for a WebSocket: read as the host holds them (fetch-text.ts). */
const isWebSocketUpgrade = (init: HeadersInit | undefined) =>
  hostGet(init instanceof Headers ? init : new Headers(init), "upgrade")?.toLowerCase() ===
  "websocket";

/** The host realm's `fetch`, looked up at each call (a host may replace it: stand-ins, tests). */
export const hostFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

/**
 * The mark of a fetch to the host's network (ws/workers-fetch.ts's `HOST_NETWORK_FETCH`, the same
 * registered symbol): Worker code's `fetch()` gives it a request's cache mode as the host's own.
 */
const HOST_NETWORK_FETCH = Symbol.for("cellb.hostNetworkFetch");

/**
 * The global `fetch` of Worker code over `base` (the host's): an http(s) URL whose addresses the
 * filter refuses rejects as workerd's does, and every connection the host's client makes (a
 * redirect's too) goes through `network.fetchInit` where the host can check it.
 */
export function guardedFetch(base: typeof fetch, network: WorkerNetwork): typeof fetch {
  const guarded = (async (input: RequestInfo | URL, init?: RequestInit) => {
    let url: URL | undefined;
    try {
      url = new URL(input instanceof Request ? input.url : String(input));
    } catch {
      url = undefined; // the host's fetch reports it
    }
    if (url && (url.protocol === "http:" || url.protocol === "https:")) {
      if (await refusedUrl(network, url)) {
        const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined);
        throw isWebSocketUpgrade(headers)
          ? internalError()
          : fetchRefused(hostOf(url), portOf(url));
      }
    }
    try {
      return await base(input, network.fetchInit ? { ...init, ...network.fetchInit } : init);
    } catch (err) {
      const cause = (err as { cause?: unknown })?.cause;
      if (cause instanceof NetworkRefusedError) throw fetchRefused(cause.host, cause.port);
      throw err;
    }
  }) as typeof fetch;
  return Object.defineProperty(guarded, HOST_NETWORK_FETCH, { value: true });
}
