// A TLS 1.3 server (RFC 8446) for intercepted HTTPS: it terminates the guest's TLS so that its
// requests can go to the intercept's fetcher. Only what a fence needs: TLS 1.3 only,
// TLS_AES_128_GCM_SHA256, X25519 or P-256 key shares (no HelloRetryRequest), an ECDSA P-256
// certificate, no client certificates, no resumption, ALPN http/1.1. WebCrypto only (WinterTC):
// Node and browsers.

import type { ByteDuplex, ByteReader } from "../http1.ts";
import { ecdsaDer, type Leaf } from "./ca.ts";

const subtle = () => globalThis.crypto.subtle;
const enc = new TextEncoder();
const RECORD_MAX = 16384;
const CT = { ccs: 20, alert: 21, handshake: 22, data: 23 } as const;
const HS = {
  clientHello: 1,
  serverHello: 2,
  encryptedExtensions: 8,
  certificate: 11,
  certificateVerify: 15,
  finished: 20,
  keyUpdate: 24,
} as const;
const GROUP = { x25519: 0x001d, p256: 0x0017 } as const;

export class TlsError extends Error {
  readonly alert: number;
  constructor(alert: number, message: string) {
    super(message);
    this.alert = alert;
  }
}

const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const u8 = (n: number) => new Uint8Array([n & 255]);
const u16 = (n: number) => new Uint8Array([(n >> 8) & 255, n & 255]);
const u24 = (n: number) => new Uint8Array([(n >> 16) & 255, (n >> 8) & 255, n & 255]);
const vec8 = (b: Uint8Array) => cat(u8(b.length), b);
const vec16 = (b: Uint8Array) => cat(u16(b.length), b);
const vec24 = (b: Uint8Array) => cat(u24(b.length), b);
const handshake = (type: number, body: Uint8Array) => cat(u8(type), u24(body.length), body);
const bs = (b: Uint8Array) => b as BufferSource;

// ---- HKDF (RFC 5869) and the TLS 1.3 key schedule ----------------------------------------------
async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await subtle().importKey("raw", bs(key), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return new Uint8Array(await subtle().sign("HMAC", k, bs(data)));
}
const sha256 = async (data: Uint8Array) =>
  new Uint8Array(await subtle().digest("SHA-256", bs(data)));
const extract = (salt: Uint8Array, ikm: Uint8Array) => hmac(salt, ikm);
async function expandLabel(secret: Uint8Array, label: string, context: Uint8Array, length: number) {
  const info = cat(u16(length), vec8(enc.encode(`tls13 ${label}`)), vec8(context));
  // HKDF-Expand with one block (every length here is at most 32)
  return (await hmac(secret, cat(info, u8(1)))).subarray(0, length);
}
const deriveSecret = async (secret: Uint8Array, label: string, transcript: Uint8Array) =>
  expandLabel(secret, label, await sha256(transcript), 32);

/** One direction's record protection: AES-128-GCM with a per-record nonce. */
class Protection {
  #key: Promise<CryptoKey>;
  #iv: Promise<Uint8Array>;
  #seq = 0n;
  constructor(secret: Uint8Array) {
    this.#key = expandLabel(secret, "key", new Uint8Array(0), 16).then((k) =>
      subtle().importKey("raw", bs(k), "AES-GCM", false, ["encrypt", "decrypt"]),
    );
    this.#iv = expandLabel(secret, "iv", new Uint8Array(0), 12);
  }
  async #nonce(): Promise<Uint8Array> {
    const iv = (await this.#iv).slice();
    const seq = this.#seq++;
    for (let i = 0; i < 8; i++) iv[11 - i] ^= Number((seq >> BigInt(8 * i)) & 0xffn);
    return iv;
  }
  async seal(type: number, content: Uint8Array): Promise<Uint8Array> {
    const inner = cat(content, u8(type));
    const header = cat(u8(CT.data), u16(0x0303), u16(inner.length + 16));
    const sealed = await subtle().encrypt(
      { name: "AES-GCM", iv: bs(await this.#nonce()), additionalData: bs(header) },
      await this.#key,
      bs(inner),
    );
    return cat(header, new Uint8Array(sealed));
  }
  async open(header: Uint8Array, body: Uint8Array): Promise<{ type: number; content: Uint8Array }> {
    let inner: Uint8Array;
    try {
      inner = new Uint8Array(
        await subtle().decrypt(
          { name: "AES-GCM", iv: bs(await this.#nonce()), additionalData: bs(header) },
          await this.#key,
          bs(body),
        ),
      );
    } catch {
      throw new TlsError(20, "bad record MAC");
    }
    let end = inner.length - 1;
    while (end >= 0 && inner[end] === 0) end--;
    if (end < 0) throw new TlsError(10, "a record with no content type");
    return { type: inner[end], content: inner.subarray(0, end) };
  }
}

/** Reads a byte buffer field by field (a ClientHello). */
class Cursor {
  at = 0;
  readonly b: Uint8Array;
  constructor(b: Uint8Array) {
    this.b = b;
  }
  need(n: number) {
    if (this.at + n > this.b.length) throw new TlsError(50, "a truncated message");
  }
  u8() {
    this.need(1);
    return this.b[this.at++];
  }
  u16() {
    this.need(2);
    const v = (this.b[this.at] << 8) | this.b[this.at + 1];
    this.at += 2;
    return v;
  }
  bytes(n: number) {
    this.need(n);
    const v = this.b.subarray(this.at, this.at + n);
    this.at += n;
    return v;
  }
  vec8() {
    return this.bytes(this.u8());
  }
  vec16() {
    return this.bytes(this.u16());
  }
  get done() {
    return this.at >= this.b.length;
  }
}

interface ClientHello {
  sessionId: Uint8Array;
  suites: number[];
  versions: number[];
  shares: Map<number, Uint8Array>;
  sigAlgs: number[];
  sni?: string;
  alpn: string[];
}

function parseClientHello(body: Uint8Array): ClientHello {
  const c = new Cursor(body);
  c.u16(); // legacy_version
  c.bytes(32); // random
  const sessionId = c.vec8();
  const suitesRaw = new Cursor(c.vec16());
  const suites: number[] = [];
  while (!suitesRaw.done) suites.push(suitesRaw.u16());
  c.vec8(); // compression methods
  const hello: ClientHello = {
    sessionId,
    suites,
    versions: [],
    shares: new Map(),
    sigAlgs: [],
    alpn: [],
  };
  const exts = new Cursor(c.done ? new Uint8Array(0) : c.vec16());
  while (!exts.done) {
    const type = exts.u16();
    const data = new Cursor(exts.vec16());
    if (type === 0) {
      // server_name: the first host_name
      const list = new Cursor(data.vec16());
      while (!list.done) {
        const kind = list.u8();
        const value = list.vec16();
        if (kind === 0 && hello.sni === undefined)
          hello.sni = new TextDecoder().decode(value).toLowerCase();
      }
    } else if (type === 43) {
      const list = new Cursor(data.vec8());
      while (!list.done) hello.versions.push(list.u16());
    } else if (type === 51) {
      const list = new Cursor(data.vec16());
      while (!list.done) {
        const group = list.u16();
        hello.shares.set(group, list.vec16());
      }
    } else if (type === 13) {
      const list = new Cursor(data.vec16());
      while (!list.done) hello.sigAlgs.push(list.u16());
    } else if (type === 16) {
      const list = new Cursor(data.vec16());
      while (!list.done) hello.alpn.push(new TextDecoder().decode(list.vec8()));
    }
  }
  return hello;
}

/** The server's key share and the shared secret, for the first group both sides can use. */
async function keyExchange(shares: Map<number, Uint8Array>) {
  const x = shares.get(GROUP.x25519);
  if (x?.length === 32) {
    try {
      const pair = (await subtle().generateKey({ name: "X25519" }, false, [
        "deriveBits",
      ])) as CryptoKeyPair;
      const peer = await subtle().importKey("raw", bs(x), { name: "X25519" }, false, []);
      const shared = new Uint8Array(
        await subtle().deriveBits({ name: "X25519", public: peer }, pair.privateKey, 256),
      );
      const pub = new Uint8Array(await subtle().exportKey("raw", pair.publicKey));
      return { group: GROUP.x25519, pub, shared };
    } catch {
      // a WebCrypto without X25519: try P-256
    }
  }
  const p = shares.get(GROUP.p256);
  if (p?.length === 65) {
    const alg = { name: "ECDH", namedCurve: "P-256" } as const;
    const pair = (await subtle().generateKey(alg, false, ["deriveBits"])) as CryptoKeyPair;
    const peer = await subtle().importKey("raw", bs(p), alg, false, []);
    const shared = new Uint8Array(
      await subtle().deriveBits({ name: "ECDH", public: peer }, pair.privateKey, 256),
    );
    const pub = new Uint8Array(await subtle().exportKey("raw", pair.publicKey));
    return { group: GROUP.p256, pub, shared };
  }
  throw new TlsError(40, "no key share for X25519 or P-256 (HelloRetryRequest is not supported)");
}

export interface TlsSession {
  /** The host the client named (SNI), if it did. */
  sni?: string;
  /** The decrypted connection: the client's bytes in, the server's bytes out. */
  plain: ByteDuplex;
}

/**
 * Terminates TLS 1.3 on `conn` (its first bytes may already sit in `reader`). `certificate` picks
 * the server's certificate from the client's SNI. Resolves once the handshake is complete.
 */
export async function acceptTls(
  conn: ByteDuplex,
  reader: ByteReader,
  certificate: (sni: string | undefined) => Promise<Leaf>,
): Promise<TlsSession> {
  const w = conn.writable.getWriter();
  const write = (b: Uint8Array) => w.write(b);
  const readRecord = async (): Promise<{ header: Uint8Array; body: Uint8Array } | undefined> => {
    if ((await reader.peek()) === undefined) return undefined;
    const header = await reader.exactly(5);
    const len = (header[3] << 8) | header[4];
    if (len > RECORD_MAX + 256) throw new TlsError(22, "record overflow");
    return { header, body: await reader.exactly(len) };
  };
  const alert = async (code: number, prot?: Protection) => {
    const body = new Uint8Array([2, code]);
    await write(
      prot ? await prot.seal(CT.alert, body) : cat(u8(CT.alert), u16(0x0303), vec16(body)),
    ).catch(() => {});
    await w.close().catch(() => {});
    reader.cancel();
  };

  let hsProt: { client: Protection; server: Protection } | undefined;
  try {
    // ClientHello: plaintext handshake records, possibly fragmented
    let buf: Uint8Array = new Uint8Array(0);
    while (buf.length < 4 || buf.length < 4 + ((buf[1] << 16) | (buf[2] << 8) | buf[3])) {
      const rec = await readRecord();
      if (!rec) throw new TlsError(50, "the connection closed in the handshake");
      if (rec.header[0] !== CT.handshake) throw new TlsError(10, "expected a ClientHello");
      buf = cat(buf, rec.body);
    }
    const chLen = (buf[1] << 16) | (buf[2] << 8) | buf[3];
    if (buf[0] !== HS.clientHello || buf.length !== 4 + chLen)
      throw new TlsError(10, "expected a ClientHello alone");
    const clientHelloMsg = buf;
    const hello = parseClientHello(buf.subarray(4));
    if (!hello.versions.includes(0x0304))
      throw new TlsError(70, "the client does not offer TLS 1.3");
    if (!hello.suites.includes(0x1301))
      throw new TlsError(40, "the client does not offer TLS_AES_128_GCM_SHA256");
    if (!hello.sigAlgs.includes(0x0403))
      throw new TlsError(40, "the client does not accept ecdsa_secp256r1_sha256");
    const kx = await keyExchange(hello.shares);
    const alpn = hello.alpn.length === 0 ? undefined : "http/1.1";
    if (alpn && !hello.alpn.includes(alpn))
      throw new TlsError(120, "the client does not speak http/1.1");

    const serverHello = handshake(
      HS.serverHello,
      cat(
        u16(0x0303),
        globalThis.crypto.getRandomValues(new Uint8Array(32)),
        vec8(hello.sessionId),
        u16(0x1301),
        u8(0),
        vec16(
          cat(
            u16(43),
            vec16(u16(0x0304)), // supported_versions
            u16(51),
            vec16(cat(u16(kx.group), vec16(kx.pub))), // key_share
          ),
        ),
      ),
    );
    let transcript: Uint8Array = cat(clientHelloMsg, serverHello);
    const zeros = new Uint8Array(32);
    const early = await extract(new Uint8Array(1), zeros);
    const hsSecret = await extract(
      await deriveSecret(early, "derived", new Uint8Array(0)),
      kx.shared,
    );
    const cHs = await deriveSecret(hsSecret, "c hs traffic", transcript);
    const sHs = await deriveSecret(hsSecret, "s hs traffic", transcript);
    hsProt = { client: new Protection(cHs), server: new Protection(sHs) };

    const out: Uint8Array[] = [cat(u8(CT.handshake), u16(0x0303), vec16(serverHello))];
    if (hello.sessionId.length) out.push(new Uint8Array([CT.ccs, 3, 3, 0, 1, 1])); // compatibility mode
    const leaf = await certificate(hello.sni);
    const ee = handshake(
      HS.encryptedExtensions,
      vec16(alpn ? cat(u16(16), vec16(vec16(vec8(enc.encode(alpn))))) : new Uint8Array(0)),
    );
    const cert = handshake(
      HS.certificate,
      cat(u8(0), vec24(cat(...leaf.chain.map((der) => cat(vec24(der), u16(0)))))),
    );
    transcript = cat(transcript, ee, cert);
    const toSign = cat(
      new Uint8Array(64).fill(0x20),
      enc.encode("TLS 1.3, server CertificateVerify"),
      u8(0),
      await sha256(transcript),
    );
    const sig = ecdsaDer(
      new Uint8Array(await subtle().sign({ name: "ECDSA", hash: "SHA-256" }, leaf.key, bs(toSign))),
    );
    const cv = handshake(HS.certificateVerify, cat(u16(0x0403), vec16(sig)));
    transcript = cat(transcript, cv);
    const sFinished = handshake(
      HS.finished,
      await hmac(
        await expandLabel(sHs, "finished", new Uint8Array(0), 32),
        await sha256(transcript),
      ),
    );
    transcript = cat(transcript, sFinished);
    out.push(await hsProt.server.seal(CT.handshake, cat(ee, cert, cv, sFinished)));
    await write(cat(...out));

    const master = await extract(await deriveSecret(hsSecret, "derived", new Uint8Array(0)), zeros);
    let cAp = await deriveSecret(master, "c ap traffic", transcript);
    let sAp = await deriveSecret(master, "s ap traffic", transcript);

    // the client's Finished (after an optional ChangeCipherSpec)
    const expected = await hmac(
      await expandLabel(cHs, "finished", new Uint8Array(0), 32),
      await sha256(transcript),
    );
    for (;;) {
      const rec = await readRecord();
      if (!rec) throw new TlsError(50, "the connection closed in the handshake");
      if (rec.header[0] === CT.ccs) continue;
      if (rec.header[0] !== CT.data) throw new TlsError(10, "expected the client's Finished");
      const { type, content } = await hsProt.client.open(rec.header, rec.body);
      if (type === CT.alert)
        throw new TlsError(0, `the client refused the handshake (alert ${content[1]})`);
      if (type !== CT.handshake || content[0] !== HS.finished || content.length !== 36)
        throw new TlsError(10, "expected the client's Finished");
      const got = content.subarray(4);
      let diff = 0;
      for (let i = 0; i < 32; i++) diff |= got[i] ^ expected[i];
      if (diff) throw new TlsError(51, "the client's Finished does not verify");
      break;
    }

    // application data
    let recv = new Protection(cAp);
    let send = new Protection(sAp);
    let sending = Promise.resolve();
    const sendRecord = (type: number, content: Uint8Array) => {
      const p = sending.then(async () => write(await send.seal(type, content)));
      sending = p.catch(() => {});
      return p;
    };
    const readable = new ReadableStream<Uint8Array>({
      async pull(ctl) {
        for (;;) {
          const rec = await readRecord().catch(() => undefined);
          if (!rec) return ctl.close();
          if (rec.header[0] === CT.ccs) continue;
          const { type, content } = await recv.open(rec.header, rec.body).catch((e) => {
            ctl.error(e);
            return { type: -1, content: new Uint8Array(0) };
          });
          if (type === -1) return;
          if (type === CT.data) {
            if (content.length) return ctl.enqueue(content);
            continue;
          }
          if (type === CT.alert) return ctl.close(); // close_notify (or a fatal alert)
          if (type === CT.handshake && content[0] === HS.keyUpdate) {
            const request = content[4];
            if (content.length !== 5 || request > 1) {
              ctl.error(new TlsError(47, "a malformed KeyUpdate"));
              return;
            }
            cAp = await expandLabel(cAp, "traffic upd", new Uint8Array(0), 32);
            recv = new Protection(cAp);
            if (request === 1) {
              // update_requested: answer, then switch our own keys, as one step of the send queue
              // so that every record queued after our KeyUpdate is sealed with the new key
              const step = sending.then(async () => {
                await write(await send.seal(CT.handshake, handshake(HS.keyUpdate, u8(0))));
                sAp = await expandLabel(sAp, "traffic upd", new Uint8Array(0), 32);
                send = new Protection(sAp);
              });
              sending = step.catch(() => {});
            }
          }
          // a NewSessionTicket or anything else from the client: ignored
        }
      },
      cancel() {
        reader.cancel();
      },
    });
    const writable = new WritableStream<Uint8Array>({
      async write(chunk) {
        for (let i = 0; i < chunk.length; i += RECORD_MAX)
          await sendRecord(CT.data, chunk.subarray(i, i + RECORD_MAX));
      },
      async close() {
        await sendRecord(CT.alert, new Uint8Array([1, 0])).catch(() => {}); // close_notify
        await w.close().catch(() => {});
      },
      async abort() {
        await w.abort().catch(() => {});
      },
    });
    return { sni: hello.sni, plain: { readable, writable } };
  } catch (e) {
    await alert(e instanceof TlsError && e.alert ? e.alert : 80, hsProt?.server);
    throw e;
  }
}
