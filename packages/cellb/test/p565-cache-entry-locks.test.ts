import type { FilesApi } from "@statewalker/webrun-files";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  adoptCacheEntries,
  CacheDirectory,
  type CacheEntryLock,
  type CacheFileOpener,
  entryName,
} from "../src/bindings/cache-directory.js";

// One Cache API cache for a browser's shards and tabs (statewalker/cellb.dev#565): one OPFS
// directory several runtimes use at once, as a multithreaded workerd keeps one cache service for
// its threads ("so concurrent worker threads never race on disk expiry/rename/unlink"). Each
// call on an entry takes its lock (Web Locks in a browser, bindings/cache-locks.ts; a lock of
// the same rules here), and a match reads its head and body from one version of the entry's file
// (an OPFS `File`, whose reads fail once the file changed; a file that does so here). The
// browser's run: e2e-browser/shards-cache.spec.ts.

const utf8 = new TextEncoder();
const KEY = entryName(new Uint8Array(0), utf8.encode("https://example.com/a"));

/** A response serialized as HTTP/1.1 with `body`, fresh for an hour. */
function payload(body: Uint8Array): AsyncIterable<Uint8Array> {
  return (async function* () {
    yield utf8.encode(
      `HTTP/1.1 200 OK\r\ncache-control: max-age=3600\r\ncontent-length: ${body.length}\r\n\r\n`,
    );
    yield body;
  })();
}

const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill);

/**
 * Web Locks' rules for the names a cache asks for: granted in the order asked, shared ones
 * together, an exclusive one alone. `asked` lists every request.
 */
function webLocksLike(): CacheEntryLock & { asked: string[] } {
  const queues = new Map<
    string,
    { mode: "shared" | "exclusive"; grant: () => void; granted?: boolean }[]
  >();
  const pump = (name: string) => {
    const q = queues.get(name) ?? [];
    const held = q.filter((w) => w.granted);
    for (const w of q) {
      if (w.granted) continue;
      const free =
        held.length === 0 || (w.mode === "shared" && held.every((h) => h.mode === "shared"));
      if (!free) break;
      w.granted = true;
      held.push(w);
      w.grant();
      if (w.mode === "exclusive") break;
    }
  };
  const asked: string[] = [];
  const lock = ((entry, mode) => {
    asked.push(`${mode} ${entry}`);
    return new Promise<() => void>((got) => {
      const q = queues.get(entry) ?? [];
      queues.set(entry, q);
      const waiter: (typeof q)[number] = {
        mode,
        grant: () =>
          got(() => {
            q.splice(q.indexOf(waiter), 1);
            pump(entry);
          }),
      };
      q.push(waiter);
      pump(entry);
    });
  }) as CacheEntryLock & { asked: string[] };
  lock.asked = asked;
  return lock;
}

/**
 * `files`, and an opener whose files read as an OPFS `File` does: from the bytes they held when
 * opened, failing once the file was written, moved onto or removed since.
 */
function snapshotFiles(base: FilesApi = new MemFilesApi()) {
  const versions = new Map<string, number>();
  const bump = (path: string) => versions.set(path, (versions.get(path) ?? 0) + 1);
  const files = new Proxy(base, {
    get(t, prop, receiver) {
      const v = Reflect.get(t, prop, receiver);
      if (typeof v !== "function") return v;
      if (prop === "write" || prop === "remove")
        return (path: string, ...rest: unknown[]) => {
          bump(path);
          return v.call(t, path, ...rest);
        };
      if (prop === "move")
        return (from: string, to: string) => {
          bump(from);
          bump(to);
          return v.call(t, from, to);
        };
      return v.bind(t);
    },
  });
  const open: CacheFileOpener = async (path) => {
    const stats = await base.stats(path);
    if (stats?.kind !== "file") return undefined;
    const chunks: Uint8Array[] = [];
    for await (const c of base.read(path)) chunks.push(c);
    const held = new Uint8Array(Buffer.concat(chunks));
    const version = versions.get(path) ?? 0;
    return {
      size: held.length,
      async *read(start, length) {
        for (let at = start; at < start + length; at += 16 * 1024) {
          await Promise.resolve();
          if ((versions.get(path) ?? 0) !== version)
            throw new Error(`Cache: ${path} was replaced or removed while it was read`);
          yield held.slice(at, Math.min(start + length, at + 16 * 1024));
        }
      },
    };
  };
  return { files, open };
}

/** Whether `promise` settles within `ms`. */
async function settles(promise: Promise<unknown>, ms = 50): Promise<boolean> {
  let done = false;
  void promise.then(
    () => (done = true),
    () => (done = true),
  );
  await new Promise((r) => setTimeout(r, ms));
  return done;
}

async function readAll(reader: ReadableStreamDefaultReader<Uint8Array>, first: Uint8Array[]) {
  const chunks = [...first];
  for (;;) {
    const r = await reader.read();
    if (r.done) return new Uint8Array(Buffer.concat(chunks));
    chunks.push(r.value);
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("P565 one cache directory several runtimes use at once", () => {
  /** Two runtimes' caches over one directory, as two shards' over one OPFS directory. */
  const twoRuntimes = () => {
    const { files, open } = snapshotFiles();
    const lock = webLocksLike();
    return {
      files,
      lock,
      a: new CacheDirectory(files, { root: "", lock, open }),
      b: new CacheDirectory(files, { root: "", lock, open }),
    };
  };

  it("an entry one stored, another matches", async () => {
    const { a, b } = twoRuntimes();
    expect(await a.put(KEY, payload(bytes(10, 1)))).toBe(204);
    const hit = await b.get(KEY);
    expect(hit?.status).toBe(200);
    expect(new Uint8Array(await new Response(hit?.body).arrayBuffer())).toEqual(bytes(10, 1));
  });

  it("a put waits for a match's body being read, which reads the whole entry it matched", async () => {
    const { a, b } = twoRuntimes();
    await a.put(KEY, payload(bytes(256 * 1024, 1)));
    const hit = await a.get(KEY);
    const reader = (hit as { body: ReadableStream<Uint8Array> }).body.getReader();
    const first = await reader.read();
    // Another runtime replaces the entry meanwhile: its put waits until the body was read.
    const put = b.put(KEY, payload(bytes(100, 2)));
    expect(await settles(put)).toBe(false);
    const body = await readAll(reader, [first.value as Uint8Array]);
    expect(body.length).toBe(256 * 1024);
    expect(body.every((x) => x === 1)).toBe(true);
    expect(await put).toBe(204);
    const now = await b.get(KEY);
    expect(new Uint8Array(await new Response(now?.body).arrayBuffer())).toEqual(bytes(100, 2));
  });

  it("a match's body nobody reads holds nothing: a put goes on, and the body then fails", async () => {
    const { a, b } = twoRuntimes();
    await a.put(KEY, payload(bytes(64 * 1024, 1)));
    const unread = await a.get(KEY);
    expect(await settles(b.put(KEY, payload(bytes(10, 2))))).toBe(true);
    // Never another version's bytes, nor fewer than its head says: an error.
    await expect(new Response(unread?.body).arrayBuffer()).rejects.toThrow();
  });

  it("a body read, then left, lets its entry go after 30 s without a read", async () => {
    const { a, b } = twoRuntimes();
    await a.put(KEY, payload(bytes(256 * 1024, 1)));
    vi.useFakeTimers();
    const hit = await a.get(KEY);
    const reader = (hit as { body: ReadableStream<Uint8Array> }).body.getReader();
    await reader.read();
    const put = b.put(KEY, payload(bytes(10, 2)));
    let done = false;
    void put.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(29_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(done).toBe(true);
    expect(await put).toBe(204);
  });

  it("an entry found expired or broken is removed only if no put replaced it since", async () => {
    const { files, open } = snapshotFiles();
    const lock = webLocksLike();
    const b = new CacheDirectory(files, { root: "", lock, open });
    // The other runtime's put lands between this runtime's read and its removal: when it asks
    // for the entry's exclusive lock (with locks), or when it removes the file (without).
    let put: Promise<unknown> | undefined;
    const putFirst = () => (put ??= b.put(KEY, payload(bytes(10, 2))));
    const aFiles = new Proxy(files, {
      get(t, prop, receiver) {
        const v = Reflect.get(t, prop, receiver);
        if (prop === "remove")
          return async (path: string) => {
            await putFirst();
            return (v as FilesApi["remove"]).call(t, path);
          };
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const aLock: CacheEntryLock = async (entry, mode) => {
      if (mode === "exclusive") await putFirst();
      return lock(entry, mode);
    };
    const a = new CacheDirectory(aFiles, { root: "", lock: aLock, open });
    await files.write(`/${KEY}`, [utf8.encode("not a record")]);
    expect(await a.get(KEY)).toBeUndefined();
    await put;
    const now = await b.get(KEY);
    expect(now?.status).toBe(200);
    expect(new Uint8Array(await new Response(now?.body).arrayBuffer())).toEqual(bytes(10, 2));
  });

  it("a purge, and a put fresh for no time, take the entry's exclusive lock", async () => {
    const { a, lock } = twoRuntimes();
    await a.put(KEY, payload(bytes(10, 1)));
    expect(await a.purge(KEY)).toBe(true);
    const zero = (async function* () {
      yield utf8.encode("HTTP/1.1 200 OK\r\ncache-control: max-age=0\r\ncontent-length: 0\r\n\r\n");
    })();
    expect(await a.put(KEY, zero)).toBe(204);
    expect(lock.asked).toEqual([`exclusive ${KEY}`, `exclusive ${KEY}`, `exclusive ${KEY}`]);
  });

  it("a runtime's own entries move in, each under its exclusive lock", async () => {
    const { files, open } = snapshotFiles();
    const lock = webLocksLike();
    const own = new MemFilesApi();
    await new CacheDirectory(own, { root: "/cache" }).put(KEY, payload(bytes(10, 3)));
    expect(await adoptCacheEntries(own, "/cache", files, "", lock)).toBe(1);
    expect(lock.asked).toEqual([`exclusive ${KEY}`]);
    expect(await own.exists("/cache")).toBe(false);
    const hit = await new CacheDirectory(files, { root: "", lock, open }).get(KEY);
    expect(new Uint8Array(await new Response(hit?.body).arrayBuffer())).toEqual(bytes(10, 3));
  });
});
