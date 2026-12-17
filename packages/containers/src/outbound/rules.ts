// Which outbound intercept a connection hits: Cloudflare's address forms for
// `interceptOutboundHttp(addr, fetcher)` and `interceptOutboundHttps(addr, fetcher)`.
//
// An address is a hostname ("api.example.com"), a glob ("*.example.com"), an IP ("10.0.0.1",
// "fd00::1"), any of these with a port ("api.example.com:8080", "10.0.0.1:8080",
// "[fd00::1]:8080"), a CIDR ("10.0.0.0/8") or "*" (everything: interceptAllOutboundHttp).
//
// As workerd does (test/outbound-conformance.test.ts measures it): an address without a port
// covers the scheme's default port only (80 for HTTP, 443 for HTTPS), and when several rules
// match, the one registered first wins. Registering the same address again replaces its fetcher
// and keeps its place.

/** Cloudflare's Fetcher, as far as an intercept uses it: the target of intercepted requests. */
export interface OutboundFetcher {
  fetch(request: Request): Promise<Response>;
}

export type InterceptKind = "http" | "https";

export interface InterceptRule {
  kind: InterceptKind;
  /** The address as registered; "*" for interceptAllOutboundHttp. */
  addr: string;
  fetcher: OutboundFetcher;
}

/** Where a connection goes: the name it resolved (when it came from DNS), its IP and port. */
export interface Destination {
  host?: string;
  ip?: string;
  port: number;
}

type Matcher =
  | { type: "all" }
  | { type: "host"; host: string; port?: number }
  | { type: "glob"; re: RegExp; port?: number }
  | { type: "ip"; ip: bigint; v6: boolean; port?: number }
  | { type: "cidr"; net: bigint; bits: number; v6: boolean };

export function parseIPv4(s: string): bigint | undefined {
  const parts = s.split(".");
  if (parts.length !== 4) return undefined;
  let n = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return undefined;
    n = (n << 8n) | BigInt(p);
  }
  return n;
}

export function parseIPv6(s: string): bigint | undefined {
  if (!/^[0-9a-f:.]+$/i.test(s) || !s.includes(":")) return undefined;
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const groups = (h: string): number[] | undefined => {
    if (h === "") return [];
    const out: number[] = [];
    const parts = h.split(":");
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (i === parts.length - 1 && p.includes(".")) {
        const v4 = parseIPv4(p);
        if (v4 === undefined) return undefined;
        out.push(Number(v4 >> 16n), Number(v4 & 0xffffn));
      } else if (/^[0-9a-f]{1,4}$/i.test(p)) out.push(Number.parseInt(p, 16));
      else return undefined;
    }
    return out;
  };
  const head = groups(halves[0]);
  const tail = halves.length === 2 ? groups(halves[1]) : [];
  if (!head || !tail) return undefined;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  let n = 0n;
  for (const g of [...head, ...new Array(missing).fill(0), ...tail]) n = (n << 16n) | BigInt(g);
  return n;
}

/** An IP as [value, isV6], or undefined. IPv4-mapped IPv6 addresses read as IPv4. */
export function parseIp(s: string): [bigint, boolean] | undefined {
  const v4 = parseIPv4(s);
  if (v4 !== undefined) return [v4, false];
  const v6 = parseIPv6(s.replace(/^\[|\]$/g, ""));
  if (v6 === undefined) return undefined;
  if (v6 >> 32n === 0xffffn) return [v6 & 0xffffffffn, false];
  return [v6, true];
}

const HOST_RE =
  /^(?=.{1,253}$)[a-z0-9_*]([a-z0-9_*-]*[a-z0-9_*])?(\.[a-z0-9_*]([a-z0-9_*-]*[a-z0-9_*])?)*\.?$/;

/** Whether `name` is a plain DNS hostname (letters, digits, `-`, `_`; dot-separated labels). */
export function isHostname(name: string): boolean {
  return (
    !name.includes("*") &&
    HOST_RE.test(name) &&
    name
      .replace(/\.$/, "")
      .split(".")
      .every((l) => l.length > 0 && l.length <= 63)
  );
}

function parsePort(p: string, addr: string): number {
  const n = Number(p);
  if (!/^\d{1,5}$/.test(p) || n < 1 || n > 65535)
    throw new TypeError(`invalid port in intercept address: ${addr}`);
  return n;
}

/** Parses an intercept address; throws a TypeError on a malformed one. */
export function parseAddr(addr: string): Matcher {
  const a = addr.trim().toLowerCase();
  if (a === "*") return { type: "all" };
  const cidr = /^(.+)\/(\d{1,3})$/.exec(a);
  if (cidr) {
    const ip = parseIp(cidr[1]);
    const bits = Number(cidr[2]);
    if (!ip || bits > (ip[1] ? 128 : 32)) throw new TypeError(`invalid CIDR: ${addr}`);
    const width = BigInt(ip[1] ? 128 : 32);
    const mask = ((1n << width) - 1n) ^ ((1n << (width - BigInt(bits))) - 1n);
    return { type: "cidr", net: ip[0] & mask, bits, v6: ip[1] };
  }
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(a);
  if (bracketed) {
    const ip = parseIp(bracketed[1]);
    if (!ip) throw new TypeError(`invalid IP: ${addr}`);
    const port = bracketed[2] === undefined ? undefined : parsePort(bracketed[2], addr);
    return { type: "ip", ip: ip[0], v6: ip[1], port };
  }
  const whole = parseIp(a);
  if (whole) return { type: "ip", ip: whole[0], v6: whole[1] };
  const hp = /^(.+):(\d+)$/.exec(a);
  const hostPart = hp ? hp[1] : a;
  const port = hp ? parsePort(hp[2], addr) : undefined;
  const ip = parseIp(hostPart);
  if (ip) return { type: "ip", ip: ip[0], v6: ip[1], port };
  if (!HOST_RE.test(hostPart)) throw new TypeError(`invalid intercept address: ${addr}`);
  const host = hostPart.replace(/\.$/, "");
  if (!host.includes("*")) return { type: "host", host, port };
  const re = new RegExp(
    `^${host
      .split("*")
      .map((s) => s.replace(/[.+?^${}()|[\]\\-]/g, "\\$&"))
      .join("[a-z0-9_.-]+")}$`,
  );
  return { type: "glob", re, port };
}

export const DEFAULT_PORT: Record<InterceptKind, number> = { http: 80, https: 443 };

/** Whether `m` covers `d` (`defaultPort`: what an address without a port covers). */
function covers(m: Matcher, d: Destination, defaultPort: number): boolean {
  const host = d.host?.toLowerCase().replace(/\.$/, "");
  const ip = d.ip === undefined ? undefined : parseIp(d.ip);
  const port = (p?: number) => (p ?? defaultPort) === d.port;
  switch (m.type) {
    case "all":
      return port();
    case "host":
      return host === m.host && port(m.port);
    case "glob":
      return host !== undefined && m.re.test(host) && port(m.port);
    case "ip":
      return !!ip && ip[0] === m.ip && ip[1] === m.v6 && port(m.port);
    case "cidr": {
      if (!ip || ip[1] !== m.v6 || !port()) return false;
      const shift = BigInt((m.v6 ? 128 : 32) - m.bits);
      return ip[0] >> shift === m.net >> shift;
    }
  }
}

/**
 * A container's intercepts. `set` adds a rule or replaces the one with the same kind and address;
 * rules are never removed (Cloudflare: not while the container runs).
 */
export class InterceptTable {
  #rules = new Map<string, InterceptRule & { matcher: Matcher }>();
  #listeners = new Set<() => void>();

  set(rule: InterceptRule): void {
    const matcher = parseAddr(rule.addr);
    const key = `${rule.kind} ${rule.addr.trim().toLowerCase()}`;
    this.#rules.set(key, { ...rule, matcher });
    for (const l of this.#listeners) l();
  }

  get rules(): InterceptRule[] {
    return [...this.#rules.values()].map(({ kind, addr, fetcher }) => ({ kind, addr, fetcher }));
  }

  get size(): number {
    return this.#rules.size;
  }

  /**
   * The rule of `kind` that `d` hits (the first registered of those that cover it), or undefined.
   * `*` is the fallback: it takes `d` only when no other rule covers it, whenever it was registered.
   */
  match(kind: InterceptKind, d: Destination): InterceptRule | undefined {
    let fallback: InterceptRule | undefined;
    for (const r of this.#rules.values()) {
      if (r.kind !== kind || !covers(r.matcher, d, DEFAULT_PORT[kind])) continue;
      if (r.matcher.type !== "all") return r;
      fallback ??= r;
    }
    return fallback;
  }

  /**
   * Whether a DNS name may resolve to an intercept: some rule names it (a hostname or a glob, any
   * port), or a catch-all exists. IP-only rules never make a name resolve.
   */
  names(host: string): boolean {
    const h = host.toLowerCase().replace(/\.$/, "");
    for (const r of this.#rules.values()) {
      const m = r.matcher;
      if (m.type === "all") return true;
      if (m.type === "host" && m.host === h) return true;
      if (m.type === "glob" && m.re.test(h)) return true;
    }
    return false;
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}
