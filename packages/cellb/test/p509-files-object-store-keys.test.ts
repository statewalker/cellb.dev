// statewalker/cellb.dev#509: celld's file-layout bucket (`filesApiObjectStore`, a file per key)
// stores every key R2 and workerd serve store, an empty segment included (`""`, `a//b`, `a/`),
// and keys that are both a file and a directory (`a` and `a/b`), with `list` still complete;
// buckets written before keep their files where they were.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { NodeFilesApi } from "@statewalker/webrun-files-node";
import { afterEach, describe, expect, it } from "vitest";
import { filesApiObjectStore } from "../src/bucket/object-store.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const node = () => {
  const d = mkdtempSync(join(tmpdir(), "cellb-files-store-"));
  dirs.push(d);
  return new NodeFilesApi({ rootDir: d });
};
const text = (b: Uint8Array | undefined) => (b ? new TextDecoder().decode(b) : undefined);
const bytes = (s: string) => new TextEncoder().encode(s);

const backends = { memory: () => new MemFilesApi(), node };

for (const [name, files] of Object.entries(backends))
  describe(`celld's file-layout bucket stores every key (${name})`, () => {
    const keys = [
      "",
      "/",
      "a//b",
      "a/",
      "/lead",
      "plain",
      "dir/x",
      "dir",
      "dir/x/y",
      ".etags/x",
      ".attrs/y",
      `long/${"s".repeat(300)}`,
      "ü/key",
    ];

    it("put, get, list and delete each key", async () => {
      const store = filesApiObjectStore(files(), "/r2");
      for (const k of keys) await store.put(k, bytes(`v:${k}`), undefined, { contentType: k });
      for (const k of keys) {
        const got = await store.get(k);
        expect(text(got?.body), k).toBe(`v:${k}`);
        expect(got?.attrs?.contentType, k).toBe(k);
      }
      expect(await store.list("")).toEqual([...keys].sort());
      expect(await store.list("a/")).toEqual(["a/", "a//b"].sort());
      // Conditions see each key where it is stored.
      await expect(store.put("a//b", bytes("again"), { ifNoneMatch: "*" })).rejects.toThrow(
        /precondition/,
      );
      const etag = (await store.get("dir"))?.etag as string;
      await store.put("dir", bytes("new"), { ifMatch: etag });
      expect(text((await store.get("dir"))?.body)).toBe("new");
      for (const k of keys) await store.delete(k);
      expect(await store.list("")).toEqual([]);
      for (const k of keys) expect(await store.get(k), k).toBeUndefined();
    });

    it("a key keeps one copy when what blocked its file is gone", async () => {
      const store = filesApiObjectStore(files(), "/r2");
      await store.put("d/x", bytes("child"));
      await store.put("d", bytes("one"));
      await store.delete("d/x");
      await store.put("d", bytes("two"));
      expect(await store.list("")).toEqual(["d"]);
      expect(text((await store.get("d"))?.body)).toBe("two");
      await store.delete("d");
      expect(await store.list("")).toEqual([]);
    });

    it("an existing bucket's files stay where they were", async () => {
      const f = files();
      // A bucket as earlier CellB (and celld 0.6.3) wrote it: a file per key under the root.
      await f.write("/r2/b/k.txt", [bytes("old")]);
      await f.write("/r2/.etags/b/k.txt", [bytes("e1")]);
      await f.write("/r2/.attrs/b/k.txt.json", [bytes(JSON.stringify({ modifiedMs: 5 }))]);
      const store = filesApiObjectStore(f, "/r2");
      expect(await store.get("b/k.txt")).toEqual({ body: bytes("old"), etag: "e1", modifiedMs: 5 });
      expect(await store.list("")).toEqual(["b/k.txt"]);
      await store.put("b/new", bytes("n"));
      expect(await f.exists("/r2/b/new")).toBe(true);
    });
  });
