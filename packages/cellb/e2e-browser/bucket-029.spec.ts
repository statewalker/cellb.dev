import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import { bundleWorkerForBrowser } from "../src/project/browser-bundle.ts";
import { readWranglerConfig } from "../src/project/node-project.ts";

// A browser node on a bucket CellB 0.29 wrote (here one in this origin's OPFS, `bucket: { opfs,
// node }`; the S3, IndexedDB and in-memory kinds take the same path, browser-host.ts): the KV
// entries and the queued messages 0.29 kept in celld's layout are read after the upgrade, moved
// once into workerd's KV and Queues services inside their old cells, through the runtime, as a
// Node fleet node moves them (test/p08l-storage-format-choice.test.ts). The objects are
// test/fixtures/cellb-0.29's `bucket-kv-queue-*.json` (its README says how they were made).
const FIXTURES = resolve(import.meta.dirname, "../test/fixtures/cellb-0.29");

/** The fixture's project after the upgrade: its queue consumed, a route listing its KV. */
async function reader() {
  const dir = mkdtempSync(join(tmpdir(), "bucket-029-"));
  const config = {
    name: "fmt",
    main: "index.js",
    compatibility_date: "2026-01-01",
    kv_namespaces: [{ binding: "KV", id: "kv-2" }],
    queues: {
      producers: [{ binding: "Q", queue: "jobs" }],
      consumers: [{ queue: "jobs", max_batch_timeout: 0 }],
    },
  };
  writeFileSync(
    join(dir, "index.js"),
    `const got = [];
    const shown = (b) =>
      b instanceof Map ? { map: [...b] }
      : b instanceof ArrayBuffer ? { bytes: [...new Uint8Array(b)] }
      : ArrayBuffer.isView(b) ? { bytes: [...new Uint8Array(b.buffer, b.byteOffset, b.byteLength)] }
      : b;
    export default {
      async fetch(request, env) {
        // Values of more than 1000 bytes by their size and content (0.29's were i % 251).
        const entries = {};
        const big = {};
        for (const k of (await env.KV.list()).keys) {
          const { value, metadata } = await env.KV.getWithMetadata(k.name, "arrayBuffer");
          const bytes = new Uint8Array(value);
          const expiration = k.expiration ?? null;
          if (bytes.length > 1000)
            big[k.name] = {
              bytes: bytes.length,
              patterned: bytes.every((b, i) => b === i % 251),
              metadata,
              expiration,
            };
          else entries[k.name] = { value: new TextDecoder().decode(bytes), metadata, expiration };
        }
        const sizes = {};
        for (const name of ["large", "blob"])
          sizes[name] = (await env.KV.get(name, "arrayBuffer"))?.byteLength ?? null;
        return Response.json({ entries, big, sizes, got, n: got.length });
      },
      async queue(batch) {
        for (const m of batch.messages) {
          got.push(shown(m.body));
          m.ack();
        }
      },
    };`,
  );
  return { config, code: await bundleWorkerForBrowser(join(dir, "index.js"), {}) };
}

/** A fixture's objects, as the page puts them in the bucket (key, base64, attributes), and what
 * its project wrote (`unique`: the id of the object `/write` made). */
function bucketOf029(file: string) {
  const f = JSON.parse(readFileSync(join(FIXTURES, file), "utf8")) as {
    written?: { unique: string };
    objects: Record<string, { body: string; attrs?: Record<string, unknown> }>;
  };
  const objects = Object.entries(f.objects).map(([key, o]) => [
    key,
    gunzipSync(Buffer.from(o.body, "base64")).toString("base64"),
    o.attrs,
  ]);
  return { objects, unique: f.written?.unique };
}

const ENTRIES = {
  both: { value: "b", metadata: { n: 2 }, expiration: 4102444800 },
  expiring: { value: "until 2100", metadata: null, expiration: 4102444800 },
  meta: { value: "with metadata", metadata: { m: 1, city: "東京" }, expiration: null },
  plain: { value: "v", metadata: null, expiration: null },
};
const MESSAGES = ["hello", { a: 1 }, "as text", { map: [["k", 1]] }, { bytes: [1, 2, 3] }, [1, 2]];
type Result = { ok: boolean; error?: string; text: string; log: string[] };

for (const format of ["celld", "workerd"] as const)
  test(`CellB 0.29's KV entries and queued messages in a browser bucket (${format}'s format)`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.goto("/bucket-029/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const { config, code } = await reader();
    const bucket = `bucket-029-${format}-${Date.now().toString(36)}`;
    const run = async (job: Record<string, unknown>) => {
      // biome-ignore lint/suspicious/noExplicitAny: the page's job runner
      const r = (await page.evaluate((j) => (window as any).__run029(j), {
        config,
        code,
        bucket,
        path: "/",
        ...job,
      })) as Result;
      expect(r.ok, `${r.error}\n${r.log?.join("\n")}`).toBe(true);
      return { ...r, answer: JSON.parse(r.text) };
    };
    // The first node reads every entry, with its metadata and expiration, and gets each message.
    const { objects } = bucketOf029(`bucket-kv-queue-${format}.json`);
    const first = await run({ objects, node: "chromium-a", until: '"n":6' });
    expect(first.answer.entries).toEqual(ENTRIES);
    // The value over workerd KV's inline limit moved into the bucket (KV's blobs under
    // `services/kv/`, as workerd's cluster keeps them), which every node reads.
    const LARGE = { large: { bytes: 100_000, patterned: true, metadata: null, expiration: null } };
    expect(first.answer.big).toEqual(LARGE);
    expect(first.answer.sizes).toEqual({ large: 100_000, blob: null });
    expect(new Set(first.answer.got.map((m: unknown) => JSON.stringify(m)))).toEqual(
      new Set(MESSAGES.map((m) => JSON.stringify(m))),
    );
    expect(first.answer.n).toBe(MESSAGES.length);
    // The value over celld's (1 MiB) was in 0.29's node's own files, which the bucket never held:
    // it stays in the old cell, with a warning.
    const said = first.log.join("\n");
    expect(said).toMatch(/"kv-2": the key\(s\) "blob" stay[\s\S]*its value's file \S+ is gone/);
    expect(said).not.toMatch(/"large"/);
    // Another node, later: the same entries, the large value too, and no message again (the
    // move ran once).
    const second = await run({ node: "chromium-b", until: '"n":1', tries: 10 });
    expect(second.answer.entries).toEqual(ENTRIES);
    expect(second.answer.big).toEqual(LARGE);
    expect(second.answer.n).toBe(0);
  });

test("CellB 0.29's KV entries and queued messages in a browser's LTX directory (`ltx`)", async ({
  page,
}) => {
  // Cells kept as LTX files in an OPFS directory (`bucket: { ltx }`, celld's layout): the store
  // worker's listing finds the cells 0.29 kept the namespace and the queue in, and the runtime
  // moves them inside those cells. The directories are what 0.29.0's browser runtime left in
  // Chromium's OPFS (browser-ltx-kv-queue.json): the cells' LTX files, and in the project's files
  // the KV value over 1 MiB. One runtime reads them, so every value moves, the large ones too.
  test.setTimeout(120_000);
  // Under /labs/: the page is cross-origin isolated, as the `ltx` VFS needs.
  await page.goto("/labs/bucket-029.html");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const { config, code } = await reader();
  const id = Date.now().toString(36);
  const run = async (job: Record<string, unknown>) => {
    // biome-ignore lint/suspicious/noExplicitAny: the page's job runner
    const r = (await page.evaluate((j) => (window as any).__run029(j), {
      config,
      code,
      bucket: "",
      ltx: `ltx-029-${id}`,
      filesDir: `files-029-${id}`,
      path: "/",
      ...job,
    })) as Result;
    expect(r.ok, `${r.error}\n${r.log?.join("\n")}`).toBe(true);
    expect(r.text.startsWith("{"), `${r.text}\n${r.log.join("\n")}`).toBe(true);
    return { ...r, answer: JSON.parse(r.text) };
  };
  const f = JSON.parse(readFileSync(join(FIXTURES, "browser-ltx-kv-queue.json"), "utf8")) as {
    ltx: Record<string, string>;
    files: Record<string, string>;
  };
  const unzipped = (o: Record<string, string>) =>
    Object.entries(o).map(([path, b64]) => [
      path,
      gunzipSync(Buffer.from(b64, "base64")).toString("base64"),
    ]);
  const BIG = {
    large: { bytes: 100_000, patterned: true, metadata: null, expiration: null },
    blob: { bytes: 1_500_000, patterned: true, metadata: null, expiration: null },
  };
  const first = await run({
    ltxFiles: unzipped(f.ltx),
    projectFiles: unzipped(f.files),
    node: "chromium-a",
    until: '"n":6',
  });
  expect(first.answer.entries).toEqual(ENTRIES);
  expect(first.answer.big).toEqual(BIG);
  expect(first.answer.sizes).toEqual({ large: 100_000, blob: 1_500_000 });
  expect(new Set(first.answer.got.map((m: unknown) => JSON.stringify(m)))).toEqual(
    new Set(MESSAGES.map((m) => JSON.stringify(m))),
  );
  expect(first.answer.n).toBe(MESSAGES.length);
  expect(first.log.join("\n")).not.toMatch(/stay in the cell/);
  // Later: the same entries, and no message again (the move ran once).
  const second = await run({ node: "chromium-b", until: '"n":1', tries: 10 });
  expect(second.answer.entries).toEqual(ENTRIES);
  expect(second.answer.big).toEqual(BIG);
  expect(second.answer.n).toBe(0);
});

for (const format of ["celld", "workerd"] as const)
  test(`CellB 0.29's objects, D1 table, KV pair and R2 object in a browser bucket (${format}'s format)`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.goto("/bucket-029/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const dir = join(FIXTURES, "project");
    const { objects, unique } = bucketOf029(`bucket-${format}.json`);
    // biome-ignore lint/suspicious/noExplicitAny: the page's job runner
    const r = (await page.evaluate((j) => (window as any).__run029(j), {
      config: readWranglerConfig(dir),
      code: await bundleWorkerForBrowser(join(dir, "index.js"), {}),
      bucket: `bucket-029-${format}-${Date.now().toString(36)}`,
      objects,
      node: "chromium",
      path: `/read?unique=${unique}`,
    })) as Result;
    expect(r.ok, `${r.error}\n${r.log?.join("\n")}`).toBe(true);
    // D1's table and KV's pair too, which CellB 0.29 kept under its own namespaces: moved in.
    expect(JSON.parse(r.text)).toEqual({
      counter: 2,
      sql: 2,
      unique: 2,
      d1: 1,
      kv: "v",
      r2: "hello",
    });
  });
