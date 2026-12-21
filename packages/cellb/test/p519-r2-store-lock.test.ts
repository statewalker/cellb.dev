// statewalker/cellb.dev#519: workerd serve's R2 store (services/bucket/local.rs) holds its
// `lock` across processes around each read-then-write. CellB's port must exclude every
// runtime over one store too, not only the calls of one instance: two stores over one
// directory (two shards, two projects over one data dir, two tabs over one OPFS).
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { NodeFilesApi } from "@statewalker/webrun-files-node";
import { afterEach, describe, expect, it } from "vitest";
import { LocalBucketStore } from "../src/bindings/r2-blobs.js";
import { storeLock } from "../src/bindings/store-lock.js";
import { loadProject } from "../src/node.js";

const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "cellb-r2-lock-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const bytes = (s: string) => new TextEncoder().encode(s);

describe("the R2 store's lock excludes every store over one directory (#519)", () => {
  it("two stores over one data directory: one create-only write per key wins", async () => {
    const dir = tempDir();
    const a = new LocalBucketStore(new NodeFilesApi({ rootDir: dir }), "/r2");
    const b = new LocalBucketStore(new NodeFilesApi({ rootDir: dir }), "/r2");
    await a.open();
    await b.open();
    const keys = Array.from({ length: 40 }, (_, i) => `k${i}`);
    const results = await Promise.all(
      keys.flatMap((k) => [
        a.write(k, bytes(`a${k}`), "absent", {}, []),
        b.write(k, bytes(`b${k}`), "absent", {}, []),
      ]),
    );
    const won = results.filter((r) => r !== undefined).length;
    expect(won).toBe(keys.length);
    // The lock leaves nothing behind but workerd's own `lock` file.
    expect(statSync(join(dir, "r2", "lock")).size).toBe(0);
    expect(() => statSync(join(dir, "r2", "tmp", "lock"))).toThrow();
  });

  it("a lock file a dead process left is taken over; a live holder's is waited for", async () => {
    const dir = tempDir();
    const files = new NodeFilesApi({ rootDir: dir });
    const held = join(dir, "r2", "tmp", "lock");
    await files.mkdir("/r2/tmp");
    // A pid no process has (above Linux's pid_max), written a minute ago.
    writeFileSync(held, JSON.stringify({ pid: 2 ** 30 }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(held, old, old);
    const lock = storeLock(files, "/r2");
    expect(await lock(async () => "ran")).toBe("ran");

    // A holder that is alive (this process) and fresh: a waiter runs only once it lets go.
    writeFileSync(held, JSON.stringify({ pid: process.pid }));
    let ran = false;
    const waiting = lock(async () => {
      ran = true;
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(ran).toBe(false);
    rmSync(held);
    await waiting;
    expect(ran).toBe(true);
  });

  it("a storage without exclusive creation still serializes its own calls", async () => {
    const mem = new MemFilesApi();
    const files = new Proxy(mem, {
      get: (t, p) => (p === "createExclusive" ? undefined : Reflect.get(t, p, t)),
    });
    const lock = storeLock(files, "/r2");
    const order: number[] = [];
    await Promise.all(
      [1, 2, 3].map((n) =>
        lock(async () => {
          order.push(n);
          await new Promise((r) => setTimeout(r, 5));
          order.push(-n);
        }),
      ),
    );
    expect(order).toEqual([1, -1, 2, -2, 3, -3]);
  });
});

describe("two projects over one data directory (#519)", () => {
  it("each create-only put is won by one of them", async () => {
    const data = tempDir();
    const project = join(__dirname, "fixtures/r2-lock");
    const one = await loadProject(project, { data });
    const two = await loadProject(project, { data });
    try {
      const keys = Array.from({ length: 30 }, (_, i) => `k${i}`);
      const answers = await Promise.all(
        keys.flatMap((k) =>
          [one, two].map(async (p) => (await p.fetch(new Request(`http://localhost/${k}`))).text()),
        ),
      );
      expect(answers.filter((a) => a === "won").length).toBe(keys.length);
      expect(answers.filter((a) => a === "lost").length).toBe(keys.length);
    } finally {
      await one.close();
      await two.close();
    }
  }, 60_000);
});
