import { createHash, createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { s3ObjectStore, signV4 } from "../src/bucket/s3-object-store.js";

// AWS's published SigV4 example for S3 (GET Object with a Range header).
describe("P11b S3 Signature V4", () => {
  it("matches AWS's documented example signature", async () => {
    const h = await signV4(
      "GET",
      new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      { range: "bytes=0-9" },
      undefined,
      {
        region: "us-east-1",
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      },
      new Date("2013-05-24T00:00:00Z"),
    );
    expect(h.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });

  // S3's `?uploads` (CreateMultipartUpload), a listing of the bucket's root (`prefix=`): a
  // parameter without a value is `<name>=` in the canonical query, as SigV4 says (and workerd's
  // S3 client signs it).
  it("signs a query parameter without a value as `<name>=`", async () => {
    const o = { region: "us-east-1", accessKeyId: "AK", secretAccessKey: "secret" };
    const at = new Date("2026-12-21T10:00:00Z");
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    const hmac = (k: Buffer | string, s: string) => createHmac("sha256", k).update(s).digest();
    for (const [method, href, query] of [
      ["POST", "http://127.0.0.1:9200/b/k?uploads=", "uploads="],
      ["GET", "http://127.0.0.1:9200/b?list-type=2&prefix=", "list-type=2&prefix="],
    ]) {
      const url = new URL(href);
      const h = await signV4(method, url, {}, undefined, o, at);
      const names = "host;x-amz-content-sha256;x-amz-date";
      const canonical = [
        method,
        url.pathname,
        query,
        `host:${url.host}`,
        `x-amz-content-sha256:${sha("")}`,
        "x-amz-date:20261221T100000Z",
        "",
        names,
        sha(""),
      ].join("\n");
      const scope = "20261221/us-east-1/s3/aws4_request";
      let key = hmac("AWS4secret", "20261221");
      for (const part of ["us-east-1", "s3", "aws4_request"]) key = hmac(key, part);
      const signature = hmac(
        key,
        ["AWS4-HMAC-SHA256", "20261221T100000Z", scope, sha(canonical)].join("\n"),
      ).toString("hex");
      expect(h.authorization, href).toBe(
        `AWS4-HMAC-SHA256 Credential=AK/${scope}, SignedHeaders=${names}, Signature=${signature}`,
      );
    }
  });

  // Every S3 request is signed; the signing key changes once a day (it depends on the date, the
  // region and the secret). Deriving it each time cost four HMACs, each with a WebCrypto key
  // import, per request (statewalker/cellb.dev#208, a fleet node's CPU profile).
  it("derives the signing key once per day, region and secret", async () => {
    const o = { region: "us-east-1", accessKeyId: "AK", secretAccessKey: "cached-secret" };
    const url = new URL("http://127.0.0.1:9200/cells/x");
    const day = new Date("2026-11-22T10:00:00Z");
    const first = await signV4("GET", url, {}, undefined, o, day);
    const spy = vi.spyOn(crypto.subtle, "importKey");
    try {
      for (let i = 0; i < 10; i++)
        await signV4("GET", url, {}, undefined, o, new Date(day.getTime() + i * 1000));
      expect(spy.mock.calls.length).toBeLessThanOrEqual(10); // one per signature, not five
      // the same inputs still sign the same way
      expect(await signV4("GET", url, {}, undefined, o, day)).toEqual(first);
      spy.mockClear();
      await signV4("GET", url, {}, undefined, o, new Date("2026-11-23T00:00:01Z")); // a new day
      expect(spy.mock.calls.length).toBe(5);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("P11b the S3 store's requests", () => {
  // fetch() adds `Cache-Control: no-cache` to a request of cache mode "no-store" (the Fetch
  // standard's HTTP-network-or-cache fetch), which S3 stores as an object's own Cache-Control:
  // an R2 object written with none read back `cacheControl: "no-cache"`.
  it("writes an object's Cache-Control only when it has one; reads skip the HTTP cache", async () => {
    const seen: { method?: string; url?: string; headers: IncomingHttpHeaders }[] = [];
    const server = createServer((req, res) => {
      seen.push({ method: req.method, url: req.url, headers: req.headers });
      req.resume();
      req.on("end", () => {
        if (req.method === "POST")
          res.end(
            "<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>",
          );
        else {
          res.setHeader("etag", '"e"');
          res.end(req.method === "GET" ? "x" : "");
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const { port } = server.address() as AddressInfo;
      const store = s3ObjectStore({
        endpoint: `http://127.0.0.1:${port}`,
        bucket: "b",
        region: "us-east-1",
        accessKeyId: "AK",
        secretAccessKey: "secret",
      });
      await store.put("plain", new Uint8Array([1]), undefined, { contentType: "text/plain" });
      await store.put("cached", new Uint8Array([1]), undefined, { cacheControl: "max-age=60" });
      await store.uploads!.begin("parts", { contentType: "text/plain" });
      await store.get("plain");
      const [plain, cached, begun, read] = seen;
      expect(plain.headers["cache-control"]).toBeUndefined();
      expect(plain.headers.pragma).toBeUndefined();
      expect(cached.headers["cache-control"]).toBe("max-age=60");
      expect(begun.method).toBe("POST");
      expect(begun.headers["cache-control"]).toBeUndefined();
      expect(read.method).toBe("GET");
      expect(read.headers["cache-control"]).toBe("no-cache");
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
