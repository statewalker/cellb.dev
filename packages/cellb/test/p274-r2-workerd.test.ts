// The R2 binding as workerd serve's (src/workerd/server/r2/r2.js and the binding's
// r2-bucket.c++), on both of CellB's layouts: its FilesApi one and celld's fleet bucket.
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { type R2ObjectBody, r2Bucket, r2BucketOn } from "../src/bindings/r2.js";
import { celldR2Backend } from "../src/bindings/r2-celld.js";
import { r2BucketOverEngine, workerdR2 } from "../src/bindings/r2-workerd.js";
import { filesApiObjectStore, memoryObjectStore } from "../src/bucket/object-store.js";

const buckets = {
  "workerd's engine (files)": () => r2BucketOverEngine(workerdR2(new MemFilesApi()), "b"),
  files: () => r2Bucket(new MemFilesApi(), "/r2/b", "B"),
  "celld bucket (memory)": () => r2BucketOn(celldR2Backend(memoryObjectStore(), "b"), "B"),
  "celld bucket (files)": () =>
    r2BucketOn(celldR2Backend(filesApiObjectStore(new MemFilesApi()), "b"), "B"),
};
const message = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return (e as Error).message;
  }
};

for (const [name, make] of Object.entries(buckets))
  describe(`R2 as workerd serve (${name})`, () => {
    it("an empty key is a key; one over 1024 bytes or with a `..` segment is not", async () => {
      const B = make();
      if (name === "celld bucket (files)") {
        // A file per object: the store refuses the key rather than shadow the bucket's directory.
        expect(await message(B.put("", "x"))).toMatch(/cannot store a key with an empty segment/);
        return;
      }
      expect((await B.put("", "x"))?.key).toBe("");
      expect(await ((await B.get("")) as R2ObjectBody).text()).toBe("x");
      expect((await B.list()).objects.map((o) => o.key)).toEqual([""]);
      await B.delete("");
      expect(await B.head("")).toBeNull();
      expect(await message(B.put("k".repeat(1025), "x"))).toBe(
        "put: The specified object name is not valid. (10020)",
      );
      expect(await message(B.get("a/../b"))).toBe(
        "get: The specified object name is not valid. (10020)",
      );
    });

    it("list limits, deletes of many keys, MD5 and SHA checksums", async () => {
      const B = make();
      for (const limit of [0, 1001])
        expect(await message(B.list({ limit }))).toBe(
          "list: MaxKeys params must be positive integer <= 1000. (10022)",
        );
      expect(await message(B.delete(Array.from({ length: 1001 }, (_, i) => `d${i}`)))).toBe("ok");
      expect(await message(B.put("m", "x", { md5: "0".repeat(32) }))).toBe(
        "put: The MD5 checksum you specified did not match what we received.\n" +
          "You provided a MD5 checksum with value: 00000000000000000000000000000000\n" +
          "Actual MD5 was: 9dd4e461268c8034f5c8564e155c67a6 (10037)",
      );
      expect(await message(B.put("s", "x", { sha256: "0".repeat(64) }))).toMatch(
        /^put: The SHA-256 checksum you specified did not match what we received\./,
      );
      expect(await message(B.put("big", "x", { customMetadata: { a: "b".repeat(8192) } }))).toBe(
        "put: Your metadata headers exceed the maximum allowed metadata size. (10012)",
      );
    });

    it("head and get report their range; a range past the end is refused", async () => {
      const B = make();
      await B.put("k", "hello");
      expect((await B.head("k"))?.range).toEqual({ offset: 0, length: 5 });
      const r = await B.get("k", { range: { offset: 3, length: 10 } });
      expect([r?.range, await (r as { text(): Promise<string> }).text()]).toEqual([
        { offset: 3, length: 2 },
        "lo",
      ]);
      expect((await B.get("k", { range: { offset: 5 } }))?.range).toEqual({ offset: 5, length: 0 });
      expect(await message(B.get("k", { range: { offset: 6 } }))).toBe(
        "get: The requested range is not satisfiable (10039)",
      );
      expect(await message(B.get("k", { range: { suffix: 0 } }))).toBe(
        "get: The requested range is not satisfiable (10039)",
      );
      const h = await B.get("k", { range: new Headers({ range: "bytes=9-" }) });
      expect(h?.range).toEqual({ offset: 0, length: 5 });
    });

    it("conditions: RFC 7232 precedence, weak If-None-Match, quoted etags refused", async () => {
      const B = make();
      const o = (await B.put("k", "v"))!;
      const past = new Date(o.uploaded.getTime() - 60_000);
      // If-None-Match that holds overrides If-Modified-Since.
      const got = await B.get("k", {
        onlyIf: {
          etagDoesNotMatch: "other",
          uploadedAfter: new Date(o.uploaded.getTime() + 60_000),
        },
      });
      expect(got && "text" in got).toBe(true);
      const weak = await B.get("k", { onlyIf: new Headers({ "if-none-match": `W/"${o.etag}"` }) });
      expect([weak && "text" in weak, weak?.range]).toEqual([false, { offset: 0, length: 1 }]);
      expect(await message(B.get("k", { onlyIf: { etagMatches: `"${o.etag}"` } }))).toBe(
        `Conditional ETag should not be wrapped in quotes ("${o.etag}").`,
      );
      expect((await B.put("k", "w", { onlyIf: { uploadedBefore: past } })) === null).toBe(true);
    });

    it("serializes as workerd's R2Object", async () => {
      const B = make();
      const o = await B.put("k", "x");
      expect(Object.keys(JSON.parse(JSON.stringify(o)))).toEqual([
        "storageClass",
        "customMetadata",
        "httpMetadata",
        "uploaded",
        "checksums",
        "httpEtag",
        "etag",
        "size",
        "version",
        "key",
      ]);
    });
  });
