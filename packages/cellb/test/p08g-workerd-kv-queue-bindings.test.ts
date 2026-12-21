import { describe, expect, it } from "vitest";
import { queueCompat } from "../src/bindings/queue-workerd.js";

// The KV and Queue bindings answer as workerd serve's: workerd's bindings (src/workerd/api/kv.c++
// and queue.c++) in front of its own services (src/workerd/server/kv/kv.js and queues/queues.js,
// vendored in vendor/workerd-services/) in workerd's storage format, and in front of the same
// service protocol over celld's namespace and queue cells in celld's (the default).

/** A project with KV `KV` and the producer `Q` of `jobs`, in the default storage format. */
async function project(compatibilityDate = "2026-01-01") {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { MemFilesApi } = await import("@statewalker/webrun-files-mem");
  const { loadNodeProject, nodeSqliteOpener } = await import("../src/node.js");
  const dir = mkdtempSync(join(tmpdir(), "p08g-"));
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "p",
      main: "index.js",
      compatibility_date: compatibilityDate,
      kv_namespaces: [{ binding: "KV", id: "ns" }],
      queues: { producers: [{ binding: "Q", queue: "jobs" }] },
    }),
  );
  writeFileSync(join(dir, "index.js"), "export default { fetch() { return new Response('') } }");
  const { runtime } = await loadNodeProject(dir, {
    openSql: nodeSqliteOpener(),
    files: new MemFilesApi(),
  });
  return { runtime, kv: runtime.env.KV as any, q: runtime.env.Q as any };
}

const message = async (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: Error) => `${e.name}: ${e.message}`,
  );

describe("P08g KV and Queue bindings as workerd serve's", () => {
  it("KV refuses and words as workerd's binding and KV service", async () => {
    const { runtime, kv } = await project();
    expect(await message(kv.put("..", "v"))).toBe('TypeError: ".." is not allowed as a key name.');
    expect(await message(kv.get("k", { cacheTtl: 29 }))).toBe(
      "Error: KV GET failed: 400 Invalid cache_ttl of 29. Cache TTL must be at least 30.",
    );
    expect(
      await message(kv.put("k", "v", { expiration: Math.floor(Date.now() / 1000) + 10 })),
    ).toMatch(
      /^Error: KV PUT failed: 400 Invalid expiration of \d+\. Expiration times must be at least 60 seconds in the future\.$/,
    );
    expect(await message(kv.put("k", "v", { expirationTtl: 0 }))).toBe(
      "Error: KV PUT failed: 400 Invalid expiration_ttl of 0. Please specify integer greater than 0.",
    );
    expect(await message(kv.put("k", {}))).toBe(
      "TypeError: KV put() accepts only strings, ArrayBuffers, ArrayBufferViews, and ReadableStreams as values.",
    );
    expect(await message(kv.get(["k", ""]))).toBe(
      "Error: KV GET_BULK failed: 400 Key names must not be empty",
    );
    expect(await message(kv.get([]))).toBe(
      "Error: KV GET_BULK failed: 400 You must request a minimum of 1 key",
    );
    expect(await message(kv.list({ prefix: "p".repeat(513) }))).toBe(
      "Error: KV GET failed: 414 UTF-8 encoded length of 513 exceeds key length limit of 512.",
    );
    expect(await message(kv.list({ cursor: "!" }))).toBe(
      "Error: KV GET failed: 400 Invalid cursor.",
    );
    // A type is checked only once a value is found.
    expect(await kv.get("missing", "nonsense")).toBe(null);
    await kv.put("k", "v");
    expect(await message(kv.get("k", "nonsense"))).toBe(
      'TypeError: Unknown response type. Possible types are "text", "arrayBuffer", "json", and "stream".',
    );
    await runtime.close();
  }, 30_000);

  it("KV answers in workerd's shapes: cacheStatus, base64 cursors, bulk Maps", async () => {
    const { runtime, kv } = await project();
    await kv.put("a", "1", { metadata: { m: 1 } });
    await kv.put("b", "not json");
    await kv.put("7", '"seven"');
    expect(await kv.getWithMetadata("a")).toEqual({
      value: "1",
      metadata: { m: 1 },
      cacheStatus: "MISS",
    });
    expect(await kv.getWithMetadata("nope")).toEqual({
      value: null,
      metadata: null,
      cacheStatus: "MISS",
    });
    const first = (await kv.list({ limit: 1 })) as { cursor: string; keys: unknown[] };
    expect(first).toEqual({
      keys: [{ name: "7" }],
      list_complete: false,
      cursor: btoa("7"),
      cacheStatus: null,
    });
    const next = (await kv.list({ limit: 1, cursor: first.cursor })) as { keys: unknown[] };
    expect(next.keys).toEqual([{ name: "a", metadata: { m: 1 } }]);
    // The service answers a JSON object; the binding's Map skips index keys ("7").
    const bulk = (await kv.get(["7", "a", "missing"])) as Map<string, unknown>;
    expect([...bulk]).toEqual([
      ["a", "1"],
      ["missing", null],
    ]);
    expect([...((await kv.getWithMetadata(["a"])) as Map<string, unknown>)]).toEqual([
      ["a", { value: "1", metadata: { m: 1 } }],
    ]);
    expect(await message(kv.get(["a", "b"], "json"))).toBe(
      "Error: KV GET_BULK failed: 400 At least one of the requested keys corresponds to a non-json value",
    );
    await runtime.close();
  }, 30_000);

  it("Queue sends as workerd's binding and queue service", async () => {
    const { runtime, q } = await project();
    expect(await message(q.send(42, { contentType: "text" }))).toBe(
      'TypeError: Content Type "text" requires a value of type string, but received: number',
    );
    expect(await message(q.send(new ArrayBuffer(1), { contentType: "bytes" }))).toBe(
      'TypeError: Content Type "bytes" requires a value of type ArrayBufferView, but received: object',
    );
    // sendBatch checks the type lower-cased but serializes it as written.
    expect(await message(q.sendBatch([{ body: "x", contentType: "TEXT" }]))).toBe(
      "TypeError: Unsupported queue message content type: TEXT",
    );
    await q.send(2, { delaySeconds: -1 });
    await q.send(() => 1);
    await q.send("t", { contentType: "Text" });
    const bytes = new Uint8Array([1, 2]);
    await q.send(bytes, { contentType: "bytes" });
    expect(bytes.buffer.byteLength).toBe(0); // send() detaches what it sends
    const metrics = await q.metrics();
    expect(metrics.backlogCount).toBe(4);
    expect(metrics.oldestMessageTimestamp).toBeInstanceOf(Date);
    expect(await message(q.send("x".repeat(128_001)))).toBe(
      "Error: Queue send failed: Payload Too Large",
    );
    await runtime.close();
    const coded = await project("2026-04-01");
    expect(await message(coded.q.send("x".repeat(128_001)))).toMatch(/^Error: .* \(\d+\)$/);
    await coded.runtime.close();
    expect(queueCompat("2026-04-01", ["no_queues_json_messages"]).jsonMessages).toBe(false);
  }, 30_000);
});

describe("P08g Queue consumer as workerd serve's", () => {
  it("ids are 32 hex digits, bytes arrive as an ArrayBuffer, an undecodable batch fails at once", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { MemFilesApi } = await import("@statewalker/webrun-files-mem");
    const { loadNodeProject, nodeSqliteOpener } = await import("../src/node.js");
    const dir = mkdtempSync(join(tmpdir(), "qwd-"));
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "q",
        main: "index.js",
        compatibility_date: "2026-01-01",
        queues: {
          producers: [{ binding: "Q", queue: "jobs" }],
          consumers: [{ queue: "jobs", max_batch_size: 10, max_batch_timeout: 1, max_retries: 2 }],
        },
      }),
    );
    writeFileSync(
      join(dir, "index.js"),
      `globalThis.__seen = [];
       export default {
         async fetch(req, env) {
           const step = new URL(req.url).pathname;
           if (step === "/bytes") await env.Q.send(new Uint8Array([1, 2]), { contentType: "bytes" });
           else await env.Q.send(() => 1, { delaySeconds: -1 }); // stored as the JSON "undefined"
           return new Response("ok");
         },
         async queue(batch) {
           for (const m of batch.messages) {
             globalThis.__seen.push({ id: m.id, body: m.body instanceof ArrayBuffer ? [...new Uint8Array(m.body)] : m.body });
             m.ack();
           }
         },
       };`,
    );
    const errors: string[] = [];
    const original = console.error;
    console.error = (...a: unknown[]) => errors.push(a.join(" "));
    try {
      const g = globalThis as any;
      const { runtime } = await loadNodeProject(dir, {
        openSql: nodeSqliteOpener(),
        files: new MemFilesApi(),
      });
      await runtime.fetch(new Request("http://q/fail"));
      // Three attempts (max_retries 2), each failed at once, then the message is gone.
      for (let i = 0; i < 120 && errors.length < 3; i++)
        await new Promise((r) => setTimeout(r, 10));
      expect(errors.length).toBe(3);
      expect(errors[0]).toMatch(/^queue "jobs": delivery failed: SyntaxError/);
      await runtime.fetch(new Request("http://q/bytes"));
      for (let i = 0; i < 300 && g.__seen.length < 1; i++)
        await new Promise((r) => setTimeout(r, 10));
      expect(g.__seen).toHaveLength(1);
      expect(g.__seen[0].id).toMatch(/^[0-9a-f]{32}$/);
      expect(g.__seen[0].body).toEqual([1, 2]);
      expect(errors.length).toBe(3);
      await runtime.close();
    } finally {
      console.error = original;
    }
  }, 30_000);

  // queues.js's #deliver: a handler that throws is the outcome "exception", which retries every
  // message of the batch it did not ack; its error is logged. In both storage formats: workerd
  // serve's own queue service, and celld's queue cell settled as it settles.
  for (const format of ["celld", "workerd"] as const)
    it(`a queue() that throws retries its batch but what it acked (${format}'s format)`, async () => {
      const { mkdtempSync, writeFileSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const { MemFilesApi } = await import("@statewalker/webrun-files-mem");
      const { loadNodeProject, nodeSqliteOpener } = await import("../src/node.js");
      const dir = mkdtempSync(join(tmpdir(), "qthrow-"));
      writeFileSync(
        join(dir, "wrangler.jsonc"),
        JSON.stringify({
          name: "q",
          main: "index.js",
          compatibility_date: "2026-01-01",
          queues: {
            producers: [{ binding: "Q", queue: "jobs" }],
            consumers: [{ queue: "jobs", max_batch_size: 10, max_batch_timeout: 0 }],
          },
        }),
      );
      const seen = `__thrown_${format}`;
      writeFileSync(
        join(dir, "index.js"),
        `globalThis.${seen} = [];
         export default {
           async fetch(req, env) {
             await env.Q.sendBatch([{ body: "a" }, { body: "b" }]);
             return new Response("ok");
           },
           async queue(batch) {
             for (const m of batch.messages) globalThis.${seen}.push([m.body, m.attempts]);
             if (batch.messages[0].attempts === 1) {
               batch.messages.find((m) => m.body === "a").ack();
               throw new Error("boom");
             }
             for (const m of batch.messages) m.ack();
           },
         };`,
      );
      const errors: string[] = [];
      const original = console.error;
      console.error = (...a: unknown[]) => errors.push(a.map(String).join(" "));
      try {
        const g = globalThis as any;
        const { runtime } = await loadNodeProject(dir, {
          openSql: nodeSqliteOpener(),
          files: new MemFilesApi(),
          format,
        });
        await runtime.fetch(new Request("http://q/"));
        for (let i = 0; i < 300 && g[seen].length < 3; i++)
          await new Promise((r) => setTimeout(r, 10));
        await new Promise((r) => setTimeout(r, 300));
        expect(g[seen]).toEqual([
          ["a", 1],
          ["b", 1],
          ["b", 2],
        ]);
        expect(errors.filter((e) => e.includes("boom"))).toHaveLength(1);
        await runtime.close();
      } finally {
        console.error = original;
      }
    }, 30_000);
});
