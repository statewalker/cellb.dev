import { md5 } from "@noble/hashes/legacy.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { FilesApi } from "@statewalker/webrun-files";
import type { StoredMeta } from "./r2.js";
import type { Content, LocalBucketStore } from "./r2-blobs.js";

/**
 * The migration of CellB's R2 layout before 0.x (one directory per bucket, `r2/<bucket>/`:
 * `objects/<encoded key>` the bytes, `meta/<encoded key>.json` the object, `multipart/<id>/`
 * open uploads) into `workerd serve`'s (`r2/objects`, `r2/blobs`, … of every bucket: r2-blobs.ts).
 *
 * Each old bucket directory is first copied, whole, to `/r2-pre-workerd/<bucket>/` (its names may
 * be the new layout's: a bucket called `objects`), then its objects are written into the new
 * store as workerd's r2.js writes them, keyed `<encodeURIComponent(bucket)>/<key>`; the backup
 * gets a `.copied` file once complete, the original is removed, and once imported the backup gets a `.migrated` file. Open multipart uploads are not carried over. Etags stay the
 * objects' MD5s (an object completed from parts, which had none, gets `md5(md5)-1`, as a
 * one-part upload has in workerd); `version` values change, as workerd reports the MD5 of the
 * store's version. To roll back: stop CellB, move `/r2-pre-workerd/<bucket>/` back to
 * `/r2/<bucket>/` and remove `/r2/{lock,objects,blobs,uploads,tmp}` (later writes are lost).
 */
export async function migrateCellbR2Layout(store: LocalBucketStore): Promise<void> {
  const { files, root } = store;
  const backup = `${root}-pre-workerd`;
  const old: string[] = [];
  for await (const e of files.list(root)) {
    if (e.kind !== "directory") continue;
    const meta = await files.stats(`${e.path}/meta`);
    if (meta?.kind === "directory") old.push(e.name);
  }
  for (const name of old) {
    // Copied whole, then marked, then removed: a move may be a copy then a delete (FilesApi's
    // fallback where the storage has no move of its own), which an interruption leaves half
    // done. A backup without its `.copied` mark is such a half copy: it is made again from the
    // original, which is removed only once its backup is marked complete.
    const to = `${backup}/${name}`;
    if (!(await files.exists(`${to}/${COPIED}`))) {
      if (await files.exists(to)) await files.remove(to);
      await copyTree(files, `${root}/${name}`, to);
      await files.write(`${to}/${COPIED}`, []);
    }
    await files.remove(`${root}/${name}`);
  }
  if (!(await files.exists(backup))) return;
  for await (const e of files.list(backup)) {
    if (e.kind !== "directory" || !(await files.exists(`${e.path}/${COPIED}`))) continue;
    if (await files.exists(`${e.path}/.migrated`)) continue;
    await importBucket(store, files, e.path, e.name);
    await files.write(`${e.path}/.migrated`, []);
  }
}

/** The mark of a bucket's complete backup. */
const COPIED = ".copied";

/** Copies every file below `from` to the same path below `to`. */
async function copyTree(files: FilesApi, from: string, to: string): Promise<void> {
  for await (const e of files.list(from, { recursive: true })) {
    if (e.kind !== "file") continue;
    await files.write(`${to}${e.path.slice(from.length)}`, files.read(e.path));
  }
}

const CONTENT_FIELDS = [
  ["contentType", "content-type"],
  ["contentLanguage", "content-language"],
  ["contentDisposition", "content-disposition"],
  ["contentEncoding", "content-encoding"],
  ["cacheControl", "cache-control"],
] as const;

async function readAll(files: FilesApi, path: string): Promise<Uint8Array | undefined> {
  const s = await files.stats(path);
  if (s?.kind !== "file") return undefined;
  const chunks: Uint8Array[] = [];
  for await (const c of files.read(path)) chunks.push(c);
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

const enc = (key: string) => encodeURIComponent(key);

async function importBucket(store: LocalBucketStore, files: FilesApi, dir: string, bucket: string) {
  for await (const f of files.list(`${dir}/meta`)) {
    if (f.kind !== "file" || !f.name.endsWith(".json")) continue;
    let m: StoredMeta;
    try {
      m = JSON.parse(new TextDecoder().decode(await readAll(files, f.path)));
    } catch {
      continue;
    }
    if (typeof m?.key !== "string") continue;
    const bytes =
      (await readAll(files, `${dir}/objects/${enc(m.key) || "%empty"}`)) ?? new Uint8Array();
    const http: Record<string, string | number> = {};
    const headers: Content = {};
    for (const [field, header] of CONTENT_FIELDS) {
      const v = m.httpMetadata?.[field];
      if (typeof v !== "string" || v === "") continue;
      http[field] = v;
      if (/^[\t\x20-\x7e]*$/.test(v)) headers[header] = v;
    }
    const expiry = m.httpMetadata?.cacheExpiry;
    if (expiry !== undefined) {
      const t = new Date(expiry as unknown as string).getTime();
      if (Number.isFinite(t)) http.cacheExpiry = t;
    }
    const record = {
      custom: { ...(m.customMetadata ?? {}) },
      http,
      checksums: Object.fromEntries(
        Object.entries(m.checksums ?? {}).filter(([k, v]) => k !== "md5" && v),
      ),
      storageClass: m.storageClass || "Standard",
      uploaded: m.uploaded,
    };
    const json = JSON.stringify(record).replace(
      /[\u007f-\uffff]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
    const etag =
      m.md5 === "" || !/^[0-9a-f]{32}$/.test(m.etag) ? `${bytesToHex(md5(md5(bytes)))}-1` : m.etag;
    await store.importObject(
      `${enc(bucket)}/${m.key}`,
      {
        version: /^[0-9a-f]{32}$/.test(m.version)
          ? m.version
          : bytesToHex(md5(new TextEncoder().encode(String(m.version)))),
        etag,
        modified: m.uploaded,
        headers,
        metadata: [["workerd-r2", json]],
      },
      bytes,
    );
  }
}
