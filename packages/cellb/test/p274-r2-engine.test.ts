// R2 on workerd's own engine (vendor/workerd-r2/r2.js) and workerd's bucket store
// (r2-blobs.ts), behind the binding workerd's C++ gives it (r2-workerd.ts), and the migration of
// CellB's earlier R2 layout into that store.
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { type R2ObjectBody, r2Bucket } from "../src/bindings/r2.js";
import { migrateCellbR2Layout } from "../src/bindings/r2-migrate.js";
import { r2BucketOverEngine, workerdR2 } from "../src/bindings/r2-workerd.js";

const message = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return `${(e as Error).name}: ${(e as Error).message}`;
  }
};
const hex = (b: ArrayBuffer | undefined) =>
  b && [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const SHA256_ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

describe("R2 on workerd's engine", () => {
  // statewalker/cellb.dev#508
  it("keeps a put's SHA checksums, as workerd's record does", async () => {
    const B = r2BucketOverEngine(workerdR2(new MemFilesApi()), "b");
    const put = await B.put("k", "abc", { sha256: SHA256_ABC });
    expect(hex(put?.checksums.sha256)).toBe(SHA256_ABC);
    const head = await B.head("k");
    expect(hex(head?.checksums.sha256)).toBe(SHA256_ABC);
    expect(hex(head?.checksums.md5)).toBe("900150983cd24fb0d6963f7d28e17f72");
    expect(JSON.parse(JSON.stringify(head)).checksums).toEqual({
      md5: "900150983cd24fb0d6963f7d28e17f72",
      sha256: SHA256_ABC,
    });
  });

  it("reads, lists and deletes a key of any characters, as workerd's binding sends it in UTF-8", async () => {
    const B = r2BucketOverEngine(workerdR2(new MemFilesApi()), "b");
    await B.put("東京/é", "x");
    expect(await ((await B.get("東京/é")) as R2ObjectBody).text()).toBe("x");
    expect((await B.head("東京/é"))?.key).toBe("東京/é");
    expect((await B.list({ prefix: "東京/" })).objects.map((o) => o.key)).toEqual(["東京/é"]);
    expect((await B.list({ startAfter: "東" })).objects.map((o) => o.key)).toEqual(["東京/é"]);
    await B.delete("東京/é");
    expect(await B.head("東京/é")).toBeNull();
  });

  it("refuses checksums, ranges and part numbers as workerd's binding does", async () => {
    const B = r2BucketOverEngine(workerdR2(new MemFilesApi()), "b");
    expect(await message(B.put("k", "x", { sha256: "00" }))).toBe(
      "TypeError: SHA-256 is 64 hex characters, not 2",
    );
    expect(await message(B.put("k", "x", { md5: new Uint8Array(3) }))).toBe(
      "TypeError: MD5 is 16 bytes, not 3",
    );
    expect(await message(B.put("k", "x", { sha1: "z".repeat(40) }))).toBe(
      "TypeError: Provided SHA-1 wasn't a valid hex string",
    );
    expect(await message(B.put("k", "x", { sha1: "0".repeat(40), sha256: "0".repeat(64) }))).toBe(
      "TypeError: You cannot specify multiple hashing algorithms.",
    );
    expect(await message(B.get("k", { range: { offset: -1 } }))).toBe(
      "RangeError: Invalid range. Starting offset (-1) must be greater than or equal to 0.",
    );
    expect(await message(B.get("k", { range: { offset: 1.5 } }))).toBe(
      "RangeError: Invalid range. Starting offset (1.5) must be an integer, not floating point.",
    );
    const u = await B.createMultipartUpload("m");
    expect(await message(u.uploadPart(0, "x"))).toBe(
      "TypeError: Part number must be between 1 and 10000 (inclusive). Actual value was: 0",
    );
    expect(await message(B.list({ include: ["nope" as "httpMetadata"] }))).toBe(
      "RangeError: Unsupported include value nope",
    );
  });

  it("one store for every bucket, an object of bucket `b` at `<b>/<key>`", async () => {
    const files = new MemFilesApi();
    const A = r2BucketOverEngine(workerdR2(files), "a");
    const B = r2BucketOverEngine(workerdR2(files), "b");
    await A.put("k", "in a");
    await B.put("k", "in b");
    expect(await ((await A.get("k")) as R2ObjectBody).text()).toBe("in a");
    expect(await ((await B.get("k")) as R2ObjectBody).text()).toBe("in b");
    expect((await A.list()).objects.map((o) => o.key)).toEqual(["k"]);
    const stored = workerdR2(files).store;
    expect((await stored.index()).map((m) => m.key)).toEqual(["a/k", "b/k"]);
  });

  it("migrates CellB's earlier layout on first open, and keeps a backup", async () => {
    const files = new MemFilesApi();
    const old = r2Bucket(files, "/r2/photos", "P");
    await old.put("cat.txt", "meow", {
      httpMetadata: { contentType: "text/plain", cacheExpiry: new Date(1_800_000_000_000) },
      customMetadata: { by: "Zoë" },
    });
    await old.put("", "empty key");
    // A bucket named as one of the new layout's directories.
    await r2Bucket(files, "/r2/objects", "O").put("o", "x");
    const parts = r2Bucket(files, "/r2/photos", "P");
    const up = await parts.createMultipartUpload("big");
    await up.complete([await up.uploadPart(1, "abc")]);

    const P = r2BucketOverEngine(workerdR2(files), "photos");
    const cat = (await P.get("cat.txt")) as R2ObjectBody;
    expect(await cat.text()).toBe("meow");
    expect(cat.etag).toBe("4a4be40c96ac6314e91d93f38043a634");
    expect(cat.httpMetadata).toEqual({
      contentType: "text/plain",
      cacheExpiry: new Date(1_800_000_000_000),
    });
    expect(cat.customMetadata).toEqual({ by: "Zoë" });
    expect(await ((await P.get("")) as R2ObjectBody).text()).toBe("empty key");
    // A multipart object had no MD5: it gets a one-part upload's etag.
    expect((await P.head("big"))?.etag).toBe("af5da9f45af7a300e3aded972f8ff687-1");
    const O = r2BucketOverEngine(workerdR2(files), "objects");
    expect(await ((await O.get("o")) as R2ObjectBody).text()).toBe("x");
    expect(await files.exists("/r2-pre-workerd/photos/.migrated")).toBe(true);
    expect(await files.exists("/r2-pre-workerd/objects/meta")).toBe(true);
    expect(await files.exists("/r2/photos")).toBe(false);
    // Run again (an interrupted open), it imports nothing twice and overwrites nothing.
    await P.put("cat.txt", "purr");
    await migrateCellbR2Layout(workerdR2(files).store);
    expect(await ((await P.get("cat.txt")) as R2ObjectBody).text()).toBe("purr");
  });
  it("an interrupted backup copy (a move done as copy-then-delete) loses nothing", async () => {
    const files = new MemFilesApi();
    const old = r2Bucket(files, "/r2/photos", "P");
    await old.put("a.txt", "A");
    await old.put("b.txt", "B");
    // A half copy left by an interrupted earlier migration: the backup holds only part of it.
    for await (const e of files.list("/r2/photos", { recursive: true })) {
      if (e.kind !== "file" || !e.path.includes("a.txt")) continue;
      await files.write(e.path.replace("/r2/", "/r2-pre-workerd/"), files.read(e.path));
    }
    const P = r2BucketOverEngine(workerdR2(files), "photos");
    expect(await ((await P.get("a.txt")) as R2ObjectBody).text()).toBe("A");
    expect(await ((await P.get("b.txt")) as R2ObjectBody).text()).toBe("B");
    expect(await files.exists("/r2/photos")).toBe(false);
    expect(await files.exists("/r2-pre-workerd/photos/.copied")).toBe(true);
  });
});
