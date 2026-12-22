import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page, test } from "@playwright/test";
import { shardOf } from "../src/core/shard.ts";
import { bundleWorkerForBrowser } from "../src/node.ts";
import { parseJsonc } from "../src/project/jsonc.ts";
import { routerCode } from "./router-code.ts";

// statewalker/cellb.dev#261: the browser fragment host's hand-over, as FragmentHost's on Node
// (#199). A fragment's data exported from every shard for a move, with `handOver`, runs in no tab
// until it is reactivated or removed with its data; imported, it lands in the shards that own it.

const FIXTURES = join(import.meta.dirname, "../test/fixtures/fragments");

async function alpha() {
  const dir = join(FIXTURES, "alpha");
  return {
    config: parseJsonc(readFileSync(join(dir, "wrangler.jsonc"), "utf8")) as object,
    code: await bundleWorkerForBrowser(join(dir, "worker.js")),
  };
}

async function join2(page: Page, format?: "celld" | "workerd") {
  await page.goto("/tabs/index.html");
  await page.waitForFunction(
    () => document.body.dataset.ready === "true" || document.body.dataset.error,
  );
  expect(await page.evaluate(() => document.body.dataset.error ?? null)).toBeNull();
  await page.evaluate((job) => (window as any).__joinFragments(job), {
    shards: 2,
    router: await routerCode(),
    ...(format ? { format } : {}),
  });
}

const owned = (page: Page) => page.evaluate(() => document.body.dataset.fragmentsOwned ?? "");

const get = (page: Page, path: string) =>
  page.evaluate(async (p) => {
    const res = await fetch(`/tabs/app/${p}`);
    return { status: res.status, body: await res.text() };
  }, path);

/** Calls a test hook of the page; a rejection comes back as `{ error }`. */
const hook = (page: Page, name: string, ...args: unknown[]) =>
  page.evaluate(
    async ([n, a]) => {
      try {
        const value = await (window as any)[n as string](...(a as unknown[]));
        return { value };
      } catch (err) {
        return { error: String((err as Error)?.message ?? err) };
      }
    },
    [name, args] as const,
  ) as Promise<{ value?: any; error?: string }>;

test("a fragment moved out of a browser pool runs in no tab; reactivated, it runs on its data", async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  const id = `alpha-${Date.now().toString(36)}`;
  const f = await alpha();
  await join2(page);
  await expect.poll(() => owned(page)).toBe("0,1");
  expect((await hook(page, "__addFragment", { id, ...f })).error).toBeUndefined();
  await get(page, `fragments/${id}/x`);
  expect(JSON.parse((await get(page, `fragments/${id}/x`)).body)).toMatchObject({ n: 2 });

  // Running: no export.
  expect((await hook(page, "__exportFragment", id, true)).error).toMatch(/is running/);
  expect((await hook(page, "__handedOver", id)).value).toBeUndefined();

  await hook(page, "__disableFragment", id);
  const exported = await hook(page, "__exportFragment", id, true);
  expect(exported.error).toBeUndefined();
  const names = (exported.value as [string, unknown][]).map(([name]) => name);
  // A new pool's layout, workerd's: `<uniqueKey>/<id>.sqlite`.
  expect(names.some((n) => /^fragment-Fragment\/[0-9a-f]{64}\.sqlite$/.test(n))).toBe(true);
  expect((await hook(page, "__handedOver", id)).value).toEqual({ at: "now", to: "elsewhere" });

  // Not here, and not in a second tab, nor after a reload: the marker is in OPFS.
  expect((await hook(page, "__enableFragment", id)).error).toMatch(/handed over to elsewhere/);
  const other = await context.newPage();
  await join2(other);
  expect((await hook(other, "__addFragment", { id, ...f })).error).toMatch(/handed over/);
  await other.reload();
  await join2(other);
  expect((await hook(other, "__addFragment", { id, ...f })).error).toMatch(/handed over/);
  expect((await get(page, `fragments/${id}/x`)).status).toBe(503); // disabled here, not served
  await other.close();

  // Rolled back: it runs again on the data it kept.
  expect((await hook(page, "__reactivateFragment", id)).error).toBeUndefined();
  expect(await page.evaluate((i) => (window as any).__fragmentIds(), id)).toContain(id);
  expect(JSON.parse((await get(page, `fragments/${id}/x`)).body)).toMatchObject({ n: 3 });
  expect((await hook(page, "__handedOver", id)).value).toBeUndefined();
});

test("exported data imported before the fragment is added lands in the shards that own it", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const id = `alpha-${Date.now().toString(36)}`;
  const f = await alpha();
  await join2(page);
  await expect.poll(() => owned(page)).toBe("0,1");
  await hook(page, "__addFragment", { id, ...f });
  for (let i = 0; i < 3; i++) await get(page, `fragments/${id}/x`);
  await hook(page, "__disableFragment", id);
  const exported = await hook(page, "__exportFragment", id, true);
  const files = exported.value as [string, Uint8Array][];

  // The move's target, played by the same origin: the old data goes, the export comes back.
  await hook(page, "__removeFragment", id, true);
  expect((await hook(page, "__handedOver", id)).value).toBeUndefined();
  const written = await hook(page, "__importFragment", id, files);
  expect(written.error).toBeUndefined();
  expect((written.value as string[]).sort()).toEqual(files.map(([n]) => n).sort());
  // Again, without overwrite: refused, as the pools hold cells now.
  expect((await hook(page, "__importFragment", id, files)).error).toMatch(/already has cells/);

  await hook(page, "__addFragment", { id, ...f });
  expect(JSON.parse((await get(page, `fragments/${id}/x`)).body)).toMatchObject({ n: 4 });
});

/** The alarm index's object ids, read from an exported `__cellb_alarms.sqlite`. */
function alarmIds(bytes: Record<string, number> | Uint8Array): string[] {
  const file = join(mkdtempSync(join(tmpdir(), "alarms-")), "a.sqlite");
  writeFileSync(file, Uint8Array.from(Object.values(bytes)));
  const db = new DatabaseSync(file);
  try {
    return (db.prepare("SELECT id_hex FROM alarms").all() as { id_hex: string }[])
      .map((r) => r.id_hex)
      .sort();
  } finally {
    db.close();
  }
}

// In celld's (deprecated) format each shard keeps CellB's own alarm index, `__cellb_alarms.sqlite`.
test("the shards' alarm indexes are exported as one, and imported to the shard of each object", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const id = `alpha-${Date.now().toString(36)}`;
  const f = await alpha();
  await join2(page, "celld");
  await expect.poll(() => owned(page)).toBe("0,1");
  await hook(page, "__addFragment", { id, ...f });
  // Objects until both shards own some, each with an alarm.
  const ids: string[] = [];
  for (let i = 0; i < 16 && new Set(ids.map((x) => shardOf(x, 2))).size < 2; i++)
    ids.push(JSON.parse((await get(page, `fragments/${id}/arm?name=o${i}`)).body).id);
  expect(new Set(ids.map((x) => shardOf(x, 2))).size).toBe(2);
  await hook(page, "__disableFragment", id);
  const files = (await hook(page, "__exportFragment", id)).value as [string, Uint8Array][];
  const index = files.find(([n]) => n === "__cellb_alarms.sqlite");
  expect(index, files.map(([n]) => n).join(", ")).toBeDefined();
  expect(alarmIds(index![1])).toEqual([...ids].sort());

  // Back in: each shard's index holds its own objects' alarms, read back by an export.
  await hook(page, "__removeFragment", id, true);
  expect((await hook(page, "__importFragment", id, files)).error).toBeUndefined();
  const again = (await hook(page, "__exportFragment", id)).value as [string, Uint8Array][];
  expect(alarmIds(again.find(([n]) => n === "__cellb_alarms.sqlite")![1])).toEqual([...ids].sort());
  const byShard = await page.evaluate(async (i) => {
    const out: Record<string, number> = {};
    const root = await navigator.storage.getDirectory();
    for (const shard of [0, 1])
      out[shard] = await root.getDirectoryHandle(`.fragments-${i}-shard-${shard}`).then(
        () => 1,
        () => 0,
      );
    return out;
  }, id);
  expect(byShard).toEqual({ 0: 1, 1: 1 });
});

test("an import with overwrite replaces every shard's cells, not only those it writes to", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const id = `alpha-${Date.now().toString(36)}`;
  const f = await alpha();
  // celld's (deprecated) format: the subset leaves CellB's alarm index behind (checked below).
  await join2(page, "celld");
  await expect.poll(() => owned(page)).toBe("0,1");
  await hook(page, "__addFragment", { id, ...f });
  const ids: string[] = [];
  for (let i = 0; i < 16 && new Set(ids.map((x) => shardOf(x, 2))).size < 2; i++)
    ids.push(JSON.parse((await get(page, `fragments/${id}/arm?name=o${i}`)).body).id);
  await hook(page, "__disableFragment", id);
  const files = (await hook(page, "__exportFragment", id)).value as [string, Uint8Array][];
  // Only shard 0's objects come back, as if shard 1's were deleted at the destination.
  const kept = ids.filter((x) => shardOf(x, 2) === 0).sort();
  const subset = files.filter(([n]) => kept.some((x) => n.includes(x)));
  expect(subset.length).toBe(kept.length);

  // Without overwrite: refused, the fragment holds cells (in both shards).
  expect((await hook(page, "__importFragment", id, subset)).error).toMatch(/already has cells/);
  expect((await hook(page, "__importFragment", id, subset, true)).error).toBeUndefined();
  const after = (await hook(page, "__exportFragment", id)).value as [string, Uint8Array][];
  expect(after.map(([n]) => n).sort()).toEqual(subset.map(([n]) => n).sort());
  // No alarm index came with the subset: shard 1's old one went with its cells.
  expect(after.find(([n]) => n === "__cellb_alarms.sqlite")).toBeUndefined();
});

// statewalker/cellb.dev#274: in workerd's format each shard's pool is laid out as `workerd serve
// --data-dir`, the alarms of the objects it owns in the namespace's metadata.sqlite. The export
// carries the layout's paths and one metadata.sqlite with every shard's alarms; the import gives
// each shard its objects and their alarms back.
test("workerd's layout: the export carries every shard's alarms in one metadata.sqlite", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const id = `alpha-${Date.now().toString(36)}`;
  const f = await alpha();
  await join2(page, "workerd");
  await expect.poll(() => owned(page)).toBe("0,1");
  expect((await hook(page, "__addFragment", { id, ...f })).error).toBeUndefined();
  const ids: string[] = [];
  for (let i = 0; i < 16 && new Set(ids.map((x) => shardOf(x, 2))).size < 2; i++)
    ids.push(JSON.parse((await get(page, `fragments/${id}/arm?name=o${i}`)).body).id);
  expect(new Set(ids.map((x) => shardOf(x, 2))).size).toBe(2);
  await hook(page, "__disableFragment", id);
  const files = (await hook(page, "__exportFragment", id)).value as [string, Uint8Array][];
  const names = files.map(([n]) => n);
  for (const x of ids) expect(names).toContain(`fragment-Fragment/${x}.sqlite`);
  expect(names).not.toContain("__cellb_alarms.sqlite");
  const meta = files.find(([n]) => n === "fragment-Fragment/metadata.sqlite");
  expect(meta, names.join(", ")).toBeDefined();
  expect(metadataIds(meta![1])).toEqual([...ids].sort());

  await hook(page, "__removeFragment", id, true);
  expect((await hook(page, "__importFragment", id, files)).error).toBeUndefined();
  const again = (await hook(page, "__exportFragment", id)).value as [string, Uint8Array][];
  expect(again.map(([n]) => n).sort()).toEqual([...names].sort());
  expect(metadataIds(again.find(([n]) => n === "fragment-Fragment/metadata.sqlite")![1])).toEqual(
    [...ids].sort(),
  );
  // Back in, each object runs where its files are.
  expect((await hook(page, "__addFragment", { id, ...f })).error).toBeUndefined();
  expect(JSON.parse((await get(page, `fragments/${id}/x`)).body)).toMatchObject({ n: 1 });
});

/** The alarm ids of an exported namespace metadata.sqlite (workerd's `_cf_ALARM`). */
function metadataIds(bytes: Record<string, number> | Uint8Array): string[] {
  const file = join(mkdtempSync(join(tmpdir(), "metadata-")), "m.sqlite");
  writeFileSync(file, Uint8Array.from(Object.values(bytes)));
  const db = new DatabaseSync(file);
  try {
    return (db.prepare("SELECT actor_id FROM _cf_ALARM").all() as { actor_id: string }[])
      .map((r) => r.actor_id)
      .sort();
  } finally {
    db.close();
  }
}
