// The ephemeral CA of HTTPS intercepts: a self-signed ECDSA P-256 CA, created in memory per
// engine, and leaf certificates it issues per intercepted host. A container trusts the CA through
// a file the engine writes into it. The private keys never leave the engine's realm.
// X.509 is written with a minimal DER encoder; WebCrypto signs (WinterTC APIs only). The
// certificates pass OpenSSL's strict checks (VERIFY_X509_STRICT, Python's default).

import { parseIp } from "../rules.ts";

// ---- DER --------------------------------------------------------------------------------------
const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
function tlv(tag: number, ...content: Uint8Array[]): Uint8Array {
  const body = cat(...content);
  const n = body.length;
  const len =
    n < 0x80
      ? [n]
      : n < 0x100
        ? [0x81, n]
        : n < 0x10000
          ? [0x82, n >> 8, n & 255]
          : [0x83, n >> 16, (n >> 8) & 255, n & 255];
  return cat(new Uint8Array([tag, ...len]), body);
}
const seq = (...c: Uint8Array[]) => tlv(0x30, ...c);
const set = (...c: Uint8Array[]) => tlv(0x31, ...c);
const explicit = (n: number, ...c: Uint8Array[]) => tlv(0xa0 + n, ...c);
const octets = (b: Uint8Array) => tlv(0x04, b);
const bits = (b: Uint8Array, unused = 0) => tlv(0x03, new Uint8Array([unused]), b);
const bool = (v: boolean) => tlv(0x01, new Uint8Array([v ? 0xff : 0]));
const utf8 = (s: string) => tlv(0x0c, new TextEncoder().encode(s));
function int(b: Uint8Array): Uint8Array {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0 && b[i + 1] < 0x80) i++;
  const v = b.subarray(i);
  return tlv(0x02, v[0] >= 0x80 ? cat(new Uint8Array([0]), v) : v);
}
function oid(dotted: string): Uint8Array {
  const [a, b, ...rest] = dotted.split(".").map(Number);
  const out = [40 * a + b];
  for (const n of rest) {
    const enc = [n & 0x7f];
    for (let v = n >> 7; v > 0; v >>= 7) enc.unshift((v & 0x7f) | 0x80);
    out.push(...enc);
  }
  return tlv(0x06, new Uint8Array(out));
}
function utcTime(d: Date): Uint8Array {
  const p = (n: number) => String(n).padStart(2, "0");
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return tlv(0x17, new TextEncoder().encode(s));
}

const ECDSA_SHA256 = seq(oid("1.2.840.10045.4.3.2"));
const name = (cn: string) =>
  seq(set(seq(oid("2.5.4.10"), utf8("cellb"))), set(seq(oid("2.5.4.3"), utf8(cn))));
const ext = (id: string, critical: boolean, value: Uint8Array) =>
  seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));

/** WebCrypto's ECDSA signature (r || s) as DER (SEQUENCE { INTEGER r, INTEGER s }). */
export function ecdsaDer(p1363: Uint8Array): Uint8Array {
  const half = p1363.length / 2;
  return seq(int(p1363.subarray(0, half)), int(p1363.subarray(half)));
}

const subtle = () => globalThis.crypto.subtle;
const EC = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;

async function sign(key: CryptoKey, data: Uint8Array): Promise<Uint8Array> {
  return ecdsaDer(new Uint8Array(await subtle().sign(SIGN, key, data as BufferSource)));
}

/** The SHA-1 of a key's subjectPublicKey bits (RFC 5280's key identifier, method 1). */
async function keyId(spki: Uint8Array): Promise<Uint8Array> {
  // the BIT STRING is the SPKI's last element: skip its tag, length and unused-bits byte
  const point = spki.subarray(spki.length - 65);
  return new Uint8Array(await subtle().digest("SHA-1", point as BufferSource));
}

async function certificate(opts: {
  subject: string;
  issuer: string;
  spki: Uint8Array;
  signer: CryptoKey;
  extensions: Uint8Array[];
  days: number;
}): Promise<Uint8Array> {
  const serial = globalThis.crypto.getRandomValues(new Uint8Array(16));
  serial[0] &= 0x7f;
  const now = Date.now();
  const tbs = seq(
    explicit(0, int(new Uint8Array([2]))),
    int(serial),
    ECDSA_SHA256,
    name(opts.issuer),
    seq(utcTime(new Date(now - 86_400_000)), utcTime(new Date(now + opts.days * 86_400_000))),
    name(opts.subject),
    opts.spki,
    explicit(3, seq(...opts.extensions)),
  );
  return seq(tbs, ECDSA_SHA256, bits(await sign(opts.signer, tbs)));
}

export function pem(der: Uint8Array): string {
  let b64 = "";
  for (let i = 0; i < der.length; i += 0x8000)
    b64 += String.fromCharCode(...der.subarray(i, i + 0x8000));
  b64 = btoa(b64);
  return `-----BEGIN CERTIFICATE-----\n${b64.replace(/.{1,64}/g, "$&\n")}-----END CERTIFICATE-----\n`;
}

export interface Leaf {
  /** The leaf's DER, then the CA's. */
  chain: Uint8Array[];
  key: CryptoKey;
}

export interface InterceptCa {
  /** The CA certificate, PEM: what a container trusts. */
  readonly pem: string;
  /** A certificate for `host` (a name or an IP), issued once and kept. */
  leaf(host: string): Promise<Leaf>;
}

/** A new CA (in memory: its key is not extractable). */
export async function createInterceptCa(
  cn = "cellb containers intercept CA",
): Promise<InterceptCa> {
  const pair = (await subtle().generateKey(EC, false, ["sign", "verify"])) as CryptoKeyPair;
  const caSpki = new Uint8Array(await subtle().exportKey("spki", pair.publicKey));
  const caKeyId = await keyId(caSpki);
  const caDer = await certificate({
    subject: cn,
    issuer: cn,
    spki: caSpki,
    signer: pair.privateKey,
    days: 365,
    extensions: [
      ext("2.5.29.19", true, seq(bool(true))), // basicConstraints: CA
      ext("2.5.29.15", true, bits(new Uint8Array([0x06]), 1)), // keyUsage: keyCertSign, cRLSign
      ext("2.5.29.14", false, octets(caKeyId)), // subjectKeyIdentifier
    ],
  });
  const leaves = new Map<string, Promise<Leaf>>();
  const issue = async (host: string): Promise<Leaf> => {
    const leafPair = (await subtle().generateKey(EC, false, ["sign", "verify"])) as CryptoKeyPair;
    const spki = new Uint8Array(await subtle().exportKey("spki", leafPair.publicKey));
    const ip = parseIp(host);
    const san = ip ? tlv(0x87, ipBytes(host)) : tlv(0x82, new TextEncoder().encode(host)); // iPAddress / dNSName
    const der = await certificate({
      subject: host,
      issuer: cn,
      spki,
      signer: pair.privateKey,
      days: 30,
      extensions: [
        ext("2.5.29.19", true, seq()), // basicConstraints: not a CA
        ext("2.5.29.15", true, bits(new Uint8Array([0x80]), 7)), // keyUsage: digitalSignature
        ext("2.5.29.37", false, seq(oid("1.3.6.1.5.5.7.3.1"))), // extKeyUsage: serverAuth
        ext("2.5.29.17", false, seq(san)), // subjectAltName
        ext("2.5.29.14", false, octets(await keyId(spki))),
        ext("2.5.29.35", false, seq(tlv(0x80, caKeyId))), // authorityKeyIdentifier
      ],
    });
    return { chain: [der, caDer], key: leafPair.privateKey };
  };
  return {
    pem: pem(caDer),
    leaf(host) {
      const h = host.toLowerCase();
      let p = leaves.get(h);
      if (!p) {
        p = issue(h);
        leaves.set(h, p);
        p.catch(() => leaves.delete(h));
      }
      return p;
    },
  };
}

function ipBytes(host: string): Uint8Array {
  const [n, v6] = parseIp(host) as [bigint, boolean];
  const len = v6 ? 16 : 4;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = Number((n >> BigInt(8 * (len - 1 - i))) & 0xffn);
  return out;
}
