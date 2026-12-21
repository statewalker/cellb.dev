import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { MultipartUploads, ObjectStore } from "./object-store.js";
import {
  type ObjectAttributes,
  ObjectStoreRefusal,
  PreconditionFailedError,
} from "./object-store.js";

/**
 * An S3-compatible bucket over fetch with AWS Signature V4 (WebCrypto): Amazon S3, R2,
 * Tigris, MinIO… — the stores celld qualifies. Runs in browsers (the bucket needs a CORS
 * rule exposing ETag and allowing If-Match / If-None-Match) and on Node. Path-style URLs:
 * `${endpoint}/${bucket}/${key}`.
 */
export interface S3Options {
  endpoint: string;
  bucket: string;
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** Key prefix inside the bucket (celld's `CELLD_BUCKET` path part). */
  prefix?: string;
  /**
   * The S3 endpoint the requests are signed for, when `endpoint` is a proxy in front of it
   * (a browser page reaching a local S3 through its dev server): SigV4 covers host and path.
   */
  signAs?: string;
  fetch?: typeof fetch;
}

const enc = new TextEncoder();
// SHA-256 in JS (noble), synchronous: WebCrypto's digest costs more per call than it saves on the
// small bodies a bucket client hashes (a node's CPU profile, statewalker/cellb.dev#208).
const sha256 = async (data: Uint8Array | string) =>
  bytesToHex(nobleSha256(typeof data === "string" ? enc.encode(data) : data));
const hmac = async (key: Uint8Array | ArrayBuffer, data: string) => {
  const k = await crypto.subtle.importKey(
    "raw",
    key as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
};
/**
 * SigV4's signing key, HMAC(HMAC(HMAC(HMAC("AWS4"+secret, day), region), "s3"), "aws4_request"),
 * imported for signing. It changes once a day, so it is derived once per secret, day and region
 * instead of four HMACs and five key imports per request.
 */
const signingKeys = new Map<string, Promise<CryptoKey>>();
const signingKey = (secret: string, day: string, region: string): Promise<CryptoKey> => {
  const id = `${day}\n${region}\n${secret}`;
  let k = signingKeys.get(id);
  if (!k) {
    if (signingKeys.size >= 16) signingKeys.clear(); // yesterday's keys
    k = (async () => {
      let key: Uint8Array = await hmac(enc.encode(`AWS4${secret}`), day);
      for (const part of [region, "s3", "aws4_request"]) key = await hmac(key, part);
      return crypto.subtle.importKey(
        "raw",
        key as BufferSource,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
    })();
    k.catch(() => signingKeys.delete(id));
    signingKeys.set(id, k);
  }
  return k;
};
const uriEncode = (s: string, slash = true) => {
  const encoded = encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  // (A pattern that matches nothing else, `/$^/`, matches the empty string: `?uploads=` was
  // signed as `uploads=/`.)
  return slash ? encoded.replace(/%2F/g, "/") : encoded;
};

export async function signV4(
  method: string,
  url: URL,
  headers: Record<string, string>,
  body: Uint8Array | undefined,
  o: Pick<S3Options, "region" | "accessKeyId" | "secretAccessKey" | "sessionToken">,
  now = new Date(),
): Promise<Record<string, string>> {
  const region = o.region ?? "auto";
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const payloadHash = await sha256(body ?? new Uint8Array());
  const h: Record<string, string> = {
    ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])),
    host: url.host,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
  };
  if (o.sessionToken) h["x-amz-security-token"] = o.sessionToken;
  const names = Object.keys(h).sort();
  const query = [...url.searchParams]
    .map(([k, v]) => [uriEncode(k, false), uriEncode(v, false)])
    .sort(([a, b], [c, d]) => (a === c ? (b < d ? -1 : 1) : a < c ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonical = [
    method,
    uriEncode(decodeURIComponent(url.pathname)),
    query,
    ...names.map((n) => `${n}:${h[n].trim()}`),
    "",
    names.join(";"),
    payloadHash,
  ].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256(canonical)].join("\n");
  const signature = bytesToHex(
    new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        await signingKey(o.secretAccessKey, day, region),
        enc.encode(toSign),
      ),
    ),
  );
  h.authorization = `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
  delete h.host; // set by fetch
  return h;
}

// A browser may answer a GET from its HTTP cache (heuristic freshness), so a record read back
// (own.json after a commit) could be an old copy. Workers reject the field without a flag. Only
// reads: fetch() sends `Cache-Control: no-cache` with it, which S3 would store as a written
// object's Cache-Control.
const noStore: RequestInit =
  (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent ===
  "Cloudflare-Workers"
    ? {}
    : { cache: "no-store" };

/** An object store on an S3-compatible bucket (see the module comment above). */
export function s3ObjectStore(o: S3Options): ObjectStore {
  const f = o.fetch ?? fetch;
  const base = `${o.endpoint.replace(/\/$/, "")}/${o.bucket}`;
  const signBase = `${(o.signAs ?? o.endpoint).replace(/\/$/, "")}/${o.bucket}`;
  const signed = (url: URL) => (o.signAs ? new URL(signBase + url.href.slice(base.length)) : url);
  // celld's `s3://BUCKET/PREFIX` puts keys under "PREFIX/": a prefix is a directory.
  const root = o.prefix ? (o.prefix.endsWith("/") ? o.prefix : `${o.prefix}/`) : "";
  const full = (key: string) => `${root}${key}`;
  const call = async (
    method: string,
    url: URL,
    headers: Record<string, string> = {},
    body?: Uint8Array,
  ) =>
    f(url, {
      ...(method === "GET" || method === "HEAD" ? noStore : {}),
      method,
      headers: await signV4(method, signed(url), headers, body, o),
      body: body as BodyInit | undefined,
    });
  const objectUrl = (key: string, query: [string, string][] = []) => {
    const url = new URL(`${base}/${uriEncode(full(key))}`);
    for (const [k, v] of query) url.searchParams.set(k, v);
    return url;
  };
  // Content headers as headers, user metadata as x-amz-meta-* (celld's R2 record is the
  // ASCII-escaped JSON under x-amz-meta-celld-r2, workerd's under x-amz-meta-workerd-r2).
  const described = (attrs: ObjectAttributes | undefined) => {
    const headers: Record<string, string> = {};
    for (const [field, header] of S3_HEADERS)
      if (attrs?.[field]) headers[header] = attrs[field] as string;
    for (const [name, value] of Object.entries(attrs?.metadata ?? {}))
      headers[`x-amz-meta-${name.toLowerCase()}`] = value;
    return headers;
  };
  // S3's multipart calls, as workerd's S3 client makes them (cluster/client.rs `S3Multipart`).
  const uploads: MultipartUploads = {
    async begin(key, attrs) {
      const r = await call("POST", objectUrl(key, [["uploads", ""]]), described(attrs));
      const xml = await r.text();
      if (r.status !== 200) throw refusal("BEGIN", key, r.status, xml);
      const id = unxml(/<UploadId>([^<]*)<\/UploadId>/.exec(xml)?.[1] ?? "");
      if (!id) throw new Error(`S3 BEGIN ${key}: 200 without an UploadId`);
      return id;
    },
    async part(key, upload, n, body) {
      const url = objectUrl(key, [
        ["partNumber", String(n)],
        ["uploadId", upload],
      ]);
      const r = await call("PUT", url, {}, body);
      if (r.status !== 200) throw refusal("PART", key, r.status, await r.text());
      await r.body?.cancel();
      const etag = unquote(r.headers.get("etag") ?? "");
      if (!etag) throw new Error(`S3 PART ${key}: 200 without an ETag`);
      return etag;
    },
    async complete(key, upload, parts) {
      let xml = "<CompleteMultipartUpload>";
      for (const [n, etag] of parts)
        xml += `<Part><PartNumber>${n}</PartNumber><ETag>"${unquote(etag)}"</ETag></Part>`;
      xml += "</CompleteMultipartUpload>";
      const r = await call("POST", objectUrl(key, [["uploadId", upload]]), {}, enc.encode(xml));
      const text = await r.text();
      // S3 sends its 200 before it assembles the object: a failure to assemble it comes as an
      // error in the body.
      if (r.status !== 200 || text.includes("<Error>"))
        throw refusal("COMPLETE", key, r.status, text);
      // S3 answers the ETag in the body alone.
      return r.headers.get("etag") || unxml(/<ETag>([^<]*)<\/ETag>/.exec(text)?.[1] ?? "");
    },
    async abort(key, upload) {
      const r = await call("DELETE", objectUrl(key, [["uploadId", upload]]));
      if (r.status === 200 || r.status === 204) return void (await r.body?.cancel());
      throw refusal("ABORT", key, r.status, await r.text());
    },
    async parts(key, upload) {
      const out: { part: number; etag: string; size: number }[] = [];
      let marker: string | undefined;
      for (;;) {
        const query: [string, string][] = [["uploadId", upload]];
        if (marker) query.push(["part-number-marker", marker]);
        const r = await call("GET", objectUrl(key, query));
        const xml = await r.text();
        if (r.status !== 200) throw refusal("PARTS", key, r.status, xml);
        for (const m of xml.matchAll(/<Part>([\s\S]*?)<\/Part>/g)) {
          const text = (name: string) =>
            unxml(new RegExp(`<${name}>([^<]*)</${name}>`).exec(m[1])?.[1] ?? "");
          const part = Number.parseInt(text("PartNumber"), 10);
          if (!Number.isInteger(part)) continue;
          out.push({ part, etag: unquote(text("ETag")), size: Number(text("Size")) || 0 });
        }
        if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) return out;
        marker = unxml(
          /<NextPartNumberMarker>([^<]*)<\/NextPartNumberMarker>/.exec(xml)?.[1] ?? "",
        );
        if (!marker) throw new Error(`S3 PARTS ${key}: truncated without a marker`);
      }
    },
  };
  return {
    uploads,
    async get(key) {
      const r = await call("GET", new URL(`${base}/${uriEncode(full(key))}`));
      if (r.status === 404) return undefined;
      if (!r.ok) throw new Error(`S3 GET ${key}: ${r.status} ${await r.text()}`);
      const attrs: ObjectAttributes = {};
      for (const [field, header] of S3_HEADERS) {
        const v = r.headers.get(header);
        if (v !== null) attrs[field] = v;
      }
      for (const [h, v] of r.headers)
        if (h.startsWith("x-amz-meta-")) {
          attrs.metadata = attrs.metadata ?? {};
          attrs.metadata[h.slice("x-amz-meta-".length)] = v;
        }
      const modified = r.headers.get("last-modified");
      return {
        body: new Uint8Array(await r.arrayBuffer()),
        etag: r.headers.get("etag") ?? "",
        attrs,
        modifiedMs: modified ? Date.parse(modified) : undefined,
      };
    },
    async put(key, body, cond, attrs) {
      const headers = described(attrs);
      if (cond?.ifNoneMatch) headers["if-none-match"] = "*";
      if (cond?.ifMatch !== undefined) headers["if-match"] = cond.ifMatch;
      const r = await call("PUT", new URL(`${base}/${uriEncode(full(key))}`), headers, body);
      // 409: a concurrent conditional write on some stores (R2, S3) — also a lost race.
      if (r.status === 412 || r.status === 409) throw new PreconditionFailedError(key);
      // A refusal (MetadataTooLarge, EntityTooLarge…) with S3's code, which R2 answers as is.
      if (!r.ok) throw refusal("PUT", key, r.status, await r.text());
      return r.headers.get("etag") ?? "";
    },
    async list(prefix, opts) {
      const keys: string[] = [];
      const limit = opts?.limit;
      let token: string | undefined;
      do {
        const url = new URL(`${base}/`);
        url.searchParams.set("list-type", "2");
        url.searchParams.set("prefix", full(prefix));
        if (limit !== undefined) url.searchParams.set("max-keys", String(Math.max(1, limit)));
        if (token) url.searchParams.set("continuation-token", token);
        const r = await call("GET", url);
        if (!r.ok) throw new Error(`S3 LIST ${prefix}: ${r.status} ${await r.text()}`);
        const xml = await r.text();
        for (const m of xml.matchAll(/<Key>([^<]*)<\/Key>/g))
          keys.push(unxml(m[1]).slice(root.length));
        token =
          /<IsTruncated>true<\/IsTruncated>/.test(xml) &&
          !(limit !== undefined && keys.length >= limit)
            ? unxml(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1] ?? "")
            : undefined;
      } while (token);
      return keys.sort();
    },
    async delete(key) {
      const r = await call("DELETE", new URL(`${base}/${uriEncode(full(key))}`));
      if (!r.ok && r.status !== 404) throw new Error(`S3 DELETE ${key}: ${r.status}`);
    },
  };
}

const unquote = (etag: string) => etag.replace(/^(W\/)?"+|"+$/g, "");

/** The S3 statuses of the codes a multipart call may answer in a 200 (CompleteMultipartUpload). */
const CODE_STATUS: Record<string, number> = {
  NoSuchUpload: 404,
  InvalidPart: 400,
  InvalidPartOrder: 400,
  EntityTooSmall: 400,
  MalformedXML: 400,
};

/** An S3 error answer as a refusal: its status (or its code's, for a 200) and its `<Code>`. */
function refusal(call: string, key: string, status: number, xml: string): ObjectStoreRefusal {
  const code = unxml(/<Code>([^<]*)<\/Code>/.exec(xml)?.[1] ?? "");
  const at = status === 200 ? (CODE_STATUS[code] ?? 500) : status;
  return new ObjectStoreRefusal(
    at,
    code,
    `S3 ${call} ${key}: ${status} ${code || xml.slice(0, 200)}`,
  );
}

const unxml = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

const S3_HEADERS: [
  "contentType" | "contentLanguage" | "contentDisposition" | "contentEncoding" | "cacheControl",
  string,
][] = [
  ["contentType", "content-type"],
  ["contentLanguage", "content-language"],
  ["contentDisposition", "content-disposition"],
  ["contentEncoding", "content-encoding"],
  ["cacheControl", "cache-control"],
];
