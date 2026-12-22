import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it, vi } from "vitest";
import { moveDiskBlobs } from "../src/bindings/disk-blobs.js";
import { filesApiObjectStore, PreconditionFailedError } from "../src/bucket/object-store.js";
import { ltxObjectsClient, serveLtxObjects } from "../src/ltx/ltx-objects.js";

// A browser's LTX store serves the objects beside its cells (`services/`) on a port of their own,
// so workerd's `bucket` services (KV's values over 64 KiB) are kept where every shard and tab over
// the store reads them, as the threads of Node shards keep them in their shared files
// (statewalker/cellb.dev#541). The shards' Chromium run: e2e-browser/shards-kv.spec.ts.

const utf8 = new TextEncoder();
const text = (b: Uint8Array | undefined) => (b ? new TextDecoder().decode(b) : undefined);

describe("P541 an LTX store's objects, served on a port", () => {
  it("get, put (with its conditions), list and delete reach the store's files", async () => {
    const files = new MemFilesApi();
    const { port1, port2 } = new MessageChannel();
    serveLtxObjects(files, port2);
    const store = ltxObjectsClient(port1);
    try {
      const etag = await store.put("services/kv/a/b/1", utf8.encode("one"), { ifNoneMatch: "*" });
      await expect(
        store.put("services/kv/a/b/1", utf8.encode("again"), { ifNoneMatch: "*" }),
      ).rejects.toBeInstanceOf(PreconditionFailedError);
      await store.put("services/kv/a/b/1", utf8.encode("two"), { ifMatch: etag });
      await store.put("services/kv/a/b/2", utf8.encode("x"), undefined, { contentType: "t/x" });
      expect(await store.list("services/kv/")).toEqual(["services/kv/a/b/1", "services/kv/a/b/2"]);
      expect(text((await store.get("services/kv/a/b/1"))?.body)).toBe("two");
      expect((await store.get("services/kv/a/b/2"))?.attrs?.contentType).toBe("t/x");
      await store.delete("services/kv/a/b/1");
      expect(await store.get("services/kv/a/b/1")).toBeUndefined();
      // Where the store's files hold them: as `filesApiObjectStore` keeps a bucket's objects.
      expect(text((await filesApiObjectStore(files, "").get("services/kv/a/b/2"))?.body)).toBe("x");
    } finally {
      store.close();
      port2.close();
    }
  });

  it("a call the store has not answered fails once the port is closed", async () => {
    const { port1 } = new MessageChannel();
    const store = ltxObjectsClient(port1);
    const pending = store.get("k");
    store.close();
    await expect(pending).rejects.toThrow("closed");
    await expect(store.get("k")).rejects.toThrow("closed");
  });
});

describe("P541 the values over 64 KiB a runtime kept in its own files move into the store's", () => {
  /** A runtime's `kv/blobs/`, as `diskService` kept KV's values there. */
  const runtimeFiles = async (blobs: Record<string, string>) => {
    const files = new MemFilesApi();
    for (const [path, value] of Object.entries(blobs))
      await files.write(`/kv/blobs/${path}`, [utf8.encode(value)]);
    return files;
  };

  it("each moves, read as the bucket service reads it, and the runtime's directory goes", async () => {
    const shared = filesApiObjectStore(new MemFilesApi(), "");
    const into = { store: shared, prefix: "services/" };
    const a = await runtimeFiles({ "ns1/b/aa": "from a", "ns2/b/ab": "also a" });
    const b = await runtimeFiles({ "ns1/b/ba": "from b" });
    expect(await moveDiskBlobs(a, "/kv/blobs", into, "kv")).toBe(2);
    expect(await moveDiskBlobs(b, "/kv/blobs", into, "kv")).toBe(1);
    expect(await shared.list("services/kv/")).toEqual([
      "services/kv/ns1/b/aa",
      "services/kv/ns1/b/ba",
      "services/kv/ns2/b/ab",
    ]);
    expect(text((await shared.get("services/kv/ns1/b/ba"))?.body)).toBe("from b");
    expect(await a.exists("/kv/blobs")).toBe(false);
    expect(await b.exists("/kv/blobs")).toBe(false);
    // Nothing left: nothing to move.
    expect(await moveDiskBlobs(a, "/kv/blobs", into, "kv")).toBe(0);
  });

  it("one whose key the store holds with other bytes stays, named in a warning", async () => {
    const shared = filesApiObjectStore(new MemFilesApi(), "");
    await shared.put("services/kv/ns/b/x", utf8.encode("other"));
    const files = await runtimeFiles({ "ns/b/x": "mine", "ns/b/y": "moves" });
    const log = vi.fn();
    expect(
      await moveDiskBlobs(files, "/kv/blobs", { store: shared, prefix: "services/" }, "kv", log),
    ).toBe(1);
    expect(text((await shared.get("services/kv/ns/b/x"))?.body)).toBe("other");
    expect(text(await read(files, "/kv/blobs/ns/b/x"))).toBe("mine");
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/"\/kv\/blobs\/ns\/b\/x" stay/));
  });

  it("a move cut short at any write or removal is finished by the next, losing nothing", async () => {
    const blobs = { "ns/b/1": "one", "ns/b/2": "two", "ns2/b/3": "three" };
    let steps = 0;
    {
      const shared = filesApiObjectStore(new MemFilesApi(), "");
      const files = await runtimeFiles(blobs);
      await moveDiskBlobs(
        stepping(files, () => steps++),
        "/kv/blobs",
        { store: stepping(shared, () => steps++), prefix: "services/" },
        "kv",
      );
    }
    expect(steps).toBe(3 + 3 + 1); // each written, each removed, then the directory
    for (let crashAt = 1; crashAt <= steps; crashAt++) {
      const shared = filesApiObjectStore(new MemFilesApi(), "");
      const files = await runtimeFiles(blobs);
      let n = 0;
      const crash = () => {
        if (++n === crashAt) throw new Error("crash");
      };
      await expect(
        moveDiskBlobs(
          stepping(files, crash),
          "/kv/blobs",
          { store: stepping(shared, crash), prefix: "services/" },
          "kv",
        ),
      ).rejects.toThrow("crash");
      const log = vi.fn();
      await moveDiskBlobs(files, "/kv/blobs", { store: shared, prefix: "services/" }, "kv", log);
      expect(log, `crash at ${crashAt}`).not.toHaveBeenCalled();
      for (const [path, value] of Object.entries(blobs))
        expect(text((await shared.get(`services/kv/${path}`))?.body), path).toBe(value);
      expect(await files.exists("/kv/blobs")).toBe(false);
    }
  });
});

async function read(files: MemFilesApi, path: string) {
  const chunks: Uint8Array[] = [];
  for await (const c of files.read(path)) chunks.push(c);
  return chunks.length === 1 ? chunks[0] : new Uint8Array(Buffer.concat(chunks));
}

/** `target`, calling `step()` before each call that writes, moves or removes (a crash point). */
function stepping<T extends object>(target: T, step: () => void): T {
  return new Proxy(target, {
    get(t, prop, receiver) {
      const v = Reflect.get(t, prop, receiver);
      if (typeof v !== "function") return v;
      if (["write", "move", "remove", "put", "delete"].includes(String(prop)))
        return (...args: unknown[]) => {
          step();
          return v.apply(t, args);
        };
      return v.bind(t);
    },
  });
}
