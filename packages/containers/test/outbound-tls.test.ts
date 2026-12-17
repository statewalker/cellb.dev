// The TLS 1.3 server of HTTPS intercepts (src/outbound/tls/), against Node's own TLS client (a
// test harness may use node:*): handshakes with X25519 and with P-256, ALPN, the CA's
// certificates under OpenSSL's checks, refusals, and data both ways across many records.
import { X509Certificate } from "node:crypto";
import { Duplex } from "node:stream";
import tls from "node:tls";
import { describe, expect, it } from "vitest";
import { ByteReader } from "../src/outbound/http1.ts";
import { createInterceptCa, type InterceptCa } from "../src/outbound/tls/ca.ts";
import { acceptTls, type TlsSession } from "../src/outbound/tls/server.ts";

/** A connected pair: Node's TLS client on one end, acceptTls on the other. */
function connect(ca: InterceptCa, options: tls.ConnectionOptions) {
  const toServer = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  const session: Promise<TlsSession> = acceptTls(
    { readable: toServer.readable, writable: toClient.writable },
    new ByteReader(toServer.readable),
    (sni) => ca.leaf(sni ?? "unnamed.test"),
  );
  const raw = Duplex.fromWeb(
    { readable: toClient.readable, writable: toServer.writable } as never,
    { objectMode: false },
  );
  const client = tls.connect({ socket: raw, servername: "api.test", ca: ca.pem, ...options });
  const secure = new Promise<void>((resolve, reject) => {
    client.once("secureConnect", resolve);
    client.once("error", reject);
  });
  return { client, session, secure };
}

async function readAll(r: ReadableStream<Uint8Array>, bytes: number): Promise<string> {
  const reader = r.getReader();
  let out = "";
  while (out.length < bytes) {
    const { value, done } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return out;
}

describe("the intercept CA", () => {
  it("issues a CA and leaves OpenSSL accepts: names, IPs, key usage", async () => {
    const ca = await createInterceptCa();
    const root = new X509Certificate(ca.pem);
    expect(root.ca).toBe(true);
    expect(root.checkIssued(root)).toBe(true);
    const leaf = new X509Certificate((await ca.leaf("API.Test")).chain[0]);
    expect(leaf.ca).toBe(false);
    expect(leaf.subjectAltName).toBe("DNS:api.test");
    expect(leaf.checkIssued(root)).toBe(true);
    expect(leaf.verify(root.publicKey)).toBe(true);
    expect(leaf.checkHost("api.test")).toBe("api.test");
    const ipLeaf = new X509Certificate((await ca.leaf("10.1.2.3")).chain[0]);
    expect(ipLeaf.checkIP("10.1.2.3")).toBe("10.1.2.3");
    // one leaf per host, kept
    expect(await ca.leaf("api.test")).toBe(await ca.leaf("api.test"));
  });
});

describe("acceptTls", () => {
  for (const curve of ["X25519", "prime256v1"]) {
    it(`completes a TLS 1.3 handshake (${curve}) and carries data both ways`, async () => {
      const ca = await createInterceptCa();
      const { client, session, secure } = connect(ca, {
        ecdhCurve: curve,
        ALPNProtocols: ["h2", "http/1.1"],
      });
      await secure;
      const s = await session;
      expect(client.getProtocol()).toBe("TLSv1.3");
      expect(client.alpnProtocol).toBe("http/1.1");
      expect(s.sni).toBe("api.test");
      // more than one record each way
      const big = "x".repeat(40_000);
      client.write(`${big}!`);
      expect(await readAll(s.plain.readable, big.length + 1)).toBe(`${big}!`);
      const w = s.plain.writable.getWriter();
      const got = new Promise<string>((resolve) => {
        let text = "";
        client.on("data", (d: Buffer) => {
          text += d.toString();
          if (text.length >= 50_001) resolve(text);
        });
      });
      await w.write(new TextEncoder().encode(`${"y".repeat(50_000)}?`));
      expect(await got).toBe(`${"y".repeat(50_000)}?`);
      // close_notify ends the client's stream
      const ended = new Promise<void>((resolve) => client.once("end", resolve));
      await w.close();
      await ended;
      client.destroy();
    });
  }

  it("a client that does not trust the CA, or asks for another name, fails the handshake", async () => {
    const ca = await createInterceptCa();
    const other = await createInterceptCa();
    const untrusted = connect(ca, { ca: other.pem });
    await expect(untrusted.secure).rejects.toThrow(/self-signed|unable to (get|verify)/);
    untrusted.session.catch(() => {});
    // the certificate is issued for the name certificate() is given, not for the SNI
    const toServer = new TransformStream<Uint8Array, Uint8Array>();
    const toClient = new TransformStream<Uint8Array, Uint8Array>();
    const s = acceptTls(
      { readable: toServer.readable, writable: toClient.writable },
      new ByteReader(toServer.readable),
      () => ca.leaf("dialled.test"),
    );
    s.catch(() => {});
    const raw = Duplex.fromWeb({
      readable: toClient.readable,
      writable: toServer.writable,
    } as never);
    const client = tls.connect({ socket: raw, servername: "other.test", ca: ca.pem });
    await expect(
      new Promise((resolve, reject) => {
        client.once("secureConnect", resolve);
        client.once("error", reject);
      }),
    ).rejects.toThrow(/does not match|altnames/);
  });

  it("refuses a client without TLS 1.3, with an alert", async () => {
    const ca = await createInterceptCa();
    const { session, secure } = connect(ca, { maxVersion: "TLSv1.2" });
    await expect(session).rejects.toThrow(/TLS 1\.3/);
    await expect(secure).rejects.toThrow();
  });
});
