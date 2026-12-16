// Pushing an image of an OCI image layout to a registry with the OCI distribution API over
// `fetch` (https://github.com/opencontainers/distribution-spec/blob/main/spec.md#push): each blob
// the registry lacks is uploaded in chunks (POST, then PATCH per chunk, then PUT with its digest),
// then the manifest is PUT under its tag. Web APIs only.
import type { FilesApi } from "@statewalker/webrun-files";
import { ANNOTATION_REF_NAME, MEDIA_TYPE_MANIFEST, type OciDescriptor } from "./export.ts";

/** Options of {@link pushOciImage}. */
export interface OciPushOptions {
  /** The registry's base URL (`http://localhost:5000`, `https://registry.example.com`) */
  registry: string;
  /** The repository (`team/app`) */
  repository: string;
  /** The manifest of the layout to push: its ref name in `index.json` (default: the only one) */
  ref?: string;
  /** The tag to push it as (default: `ref`, or `latest`) */
  tag?: string;
  /** Headers on every request (`authorization`) */
  headers?: Record<string, string>;
  /** Bytes per upload chunk (default 8 MiB) */
  chunkSize?: number;
  fetch?: typeof fetch;
}

/** What a push sent. */
export interface OciPushResult {
  /** The manifest's digest, as the registry names it */
  digest: string;
  /** Blobs uploaded (the registry lacked them) */
  uploaded: string[];
  /** Blobs the registry had already */
  skipped: string[];
}

const blobPath = (digest: string) => `/blobs/sha256/${digest.slice("sha256:".length)}`;

async function readAll(layout: FilesApi, path: string): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  for await (const c of layout.read(path)) chunks.push(c);
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

async function failed(res: Response, what: string): Promise<never> {
  const body = await res.text().catch(() => "");
  throw new Error(`${what}: ${res.status} ${res.statusText} ${body.slice(0, 500)}`.trim());
}

/** Pushes the image named `opts.ref` in `layout`'s index to the registry. */
export async function pushOciImage(layout: FilesApi, opts: OciPushOptions): Promise<OciPushResult> {
  const doFetch = opts.fetch ?? fetch;
  const chunkSize = opts.chunkSize ?? 8 * 1024 * 1024;
  const base = new URL(`/v2/${opts.repository}/`, opts.registry);
  const call = (url: string | URL, init: RequestInit = {}) =>
    doFetch(url, {
      ...init,
      headers: { ...opts.headers, ...(init.headers as Record<string, string>) },
    });

  const index = JSON.parse(new TextDecoder().decode(await readAll(layout, "/index.json"))) as {
    manifests?: OciDescriptor[];
  };
  const manifests = index.manifests ?? [];
  const entry = opts.ref
    ? manifests.find((m) => m.annotations?.[ANNOTATION_REF_NAME] === opts.ref)
    : manifests.length === 1
      ? manifests[0]
      : undefined;
  if (!entry)
    throw new Error(
      opts.ref
        ? `no manifest named ${opts.ref} in the layout`
        : "the layout holds several manifests: name one with `ref`",
    );
  const manifestBytes = await readAll(layout, blobPath(entry.digest));
  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as {
    config: OciDescriptor;
    layers: OciDescriptor[];
  };

  const uploaded: string[] = [];
  const skipped: string[] = [];
  for (const blob of [...manifest.layers, manifest.config]) {
    const head = await call(new URL(`blobs/${blob.digest}`, base), { method: "HEAD" });
    if (head.ok) {
      skipped.push(blob.digest);
      continue;
    }
    if (head.status !== 404) await failed(head, `HEAD blob ${blob.digest}`);
    const start = await call(new URL("blobs/uploads/", base), { method: "POST" });
    if (start.status !== 202) await failed(start, "starting an upload");
    let location = new URL(start.headers.get("location") ?? "", base);
    let offset = 0;
    let chunk: Uint8Array[] = [];
    let pending = 0;
    const send = async () => {
      if (!pending) return;
      const body = new Uint8Array(pending);
      let at = 0;
      for (const c of chunk) {
        body.set(c, at);
        at += c.length;
      }
      const res = await call(location, {
        method: "PATCH",
        headers: {
          "content-type": "application/octet-stream",
          "content-range": `${offset}-${offset + pending - 1}`,
        },
        body,
      });
      if (res.status !== 202) await failed(res, `uploading ${blob.digest}`);
      location = new URL(res.headers.get("location") ?? location.href, base);
      offset += pending;
      chunk = [];
      pending = 0;
    };
    for await (const c of layout.read(blobPath(blob.digest))) {
      for (let at = 0; at < c.length; ) {
        const n = Math.min(chunkSize - pending, c.length - at);
        chunk.push(c.subarray(at, at + n));
        pending += n;
        at += n;
        if (pending === chunkSize) await send();
      }
    }
    await send();
    if (offset !== blob.size)
      throw new Error(`blob ${blob.digest}: ${offset} bytes, expected ${blob.size}`);
    location.searchParams.set("digest", blob.digest);
    const done = await call(location, { method: "PUT", body: new Uint8Array(0) });
    if (done.status !== 201) await failed(done, `completing ${blob.digest}`);
    uploaded.push(blob.digest);
  }

  const tag = opts.tag ?? opts.ref ?? "latest";
  const put = await call(new URL(`manifests/${encodeURIComponent(tag)}`, base), {
    method: "PUT",
    headers: { "content-type": MEDIA_TYPE_MANIFEST },
    body: manifestBytes,
  });
  if (put.status !== 201) await failed(put, `PUT manifest ${tag}`);
  return { digest: put.headers.get("docker-content-digest") ?? entry.digest, uploaded, skipped };
}
