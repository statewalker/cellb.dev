import { expect, test } from "@playwright/test";
import { bundleProjectForBrowser } from "../conformance/browser-bundle.ts";

// Cells in workerd's format on a browser's persistent storage (statewalker/cellb.dev#269): each
// run is a fresh runtime, as a reload or another tab is, and continues from what the storage
// holds; the bucket stays bounded (compaction deletes what a snapshot covers, a new session
// prunes the older ones).
for (const kind of ["idb", "opfs"] as const)
  test(`cells persist in a ${kind} bucket in workerd's format, and the bucket stays bounded`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.goto("/projects/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const name = `wd-${kind}-${Date.now().toString(36)}`;
    const project = await bundleProjectForBrowser("counter");
    const run = async (node: string, paths: string[], pool?: string) => {
      const r = await page.evaluate((job) => (window as any).__runProject(job), {
        project,
        scenario: "counter",
        paths,
        pool,
        bucket: { [kind]: name, node, format: "workerd" },
      });
      expect(r.ok, r.error).toBe(true);
      return (r.answers as string[]).map((t) => JSON.parse(t).n);
    };
    const inc = (k: number) => Array.from({ length: k }, () => "/increment?name=x");
    // A runtime with a persistent pool of its own, then others with fresh ones, then it again.
    const pool = `cells-${name}-a`;
    expect(await run("tab-a", inc(70), pool)).toEqual(Array.from({ length: 70 }, (_, i) => i + 1));
    expect(await run("tab-b", inc(2))).toEqual([71, 72]);
    expect(await run("tab-c", inc(1))).toEqual([73]);
    expect(await run("tab-a", inc(1), pool)).toEqual([74]); // its stale local copy loses
    // Its clean stop recorded which session its copy holds (beside its OPFS pool) ...
    const records = () =>
      page.evaluate(async (dir) => {
        const out: string[] = [];
        const walk = async (h: FileSystemDirectoryHandle, path: string) => {
          for await (const [n, c] of (h as any).entries())
            if (c.kind === "directory") await walk(c, `${path}${n}/`);
            else out.push(`${path}${n}`);
        };
        await walk(await (await navigator.storage.getDirectory()).getDirectoryHandle(dir), "");
        return out;
      }, `${pool}-copies`);
    expect((await records()).filter((k) => k.startsWith("copies/"))).toHaveLength(1);
    // ... so its next run keeps that copy (nobody wrote since) and continues from it.
    expect(await run("tab-a", inc(2), pool)).toEqual([75, 76]);
    expect(await run("tab-b", inc(1))).toEqual([77]);

    // What the bucket holds for the object: one session, one snapshot.
    const keys: string[] = await page.evaluate(
      async ({ kind, name }) => {
        if (kind === "opfs") {
          const out: string[] = [];
          const walk = async (h: FileSystemDirectoryHandle, path: string) => {
            for await (const [n, c] of (h as any).entries())
              if (c.kind === "directory") await walk(c, `${path}${n}/`);
              else out.push(`${path}${n}`);
          };
          await walk(await (await navigator.storage.getDirectory()).getDirectoryHandle(name), "");
          return out;
        }
        const db: IDBDatabase = await new Promise((ok, fail) => {
          const r = indexedDB.open(name, 1);
          r.onsuccess = () => ok(r.result);
          r.onerror = () => fail(r.error);
        });
        return await new Promise<string[]>((ok) => {
          const r = db.transaction("objects").objectStore("objects").getAllKeys();
          r.onsuccess = () => ok(r.result.map(String));
        });
      },
      { kind, name },
    );
    const objectFiles = keys.filter((k) =>
      /^v1\/do\/[^/]+\/[0-9a-f]{64}\/(snapshot|log)\//.test(k),
    );
    expect(objectFiles.filter((k) => k.includes("/log/"))).toEqual([]);
    expect(objectFiles.filter((k) => k.includes("/snapshot/"))).toHaveLength(1);
  });
