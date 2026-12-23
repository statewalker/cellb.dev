// statewalker/cellb.dev#647: a browser bundle's `node:zlib` (src/node-compat/zlib.ts) beside
// Node.js's own: the same results, errors and events.
import * as real from "node:zlib";
import { describe, expect, it } from "vitest";
import * as ours from "../src/node-compat/zlib.js";
import { bundleWorkerForBrowser } from "../src/project/browser-bundle.js";

type Zlib = any;
const modes = ["deflate", "gzip", "deflateRaw"] as const;
const back = { deflate: "inflate", gzip: "gunzip", deflateRaw: "inflateRaw" } as const;
const text = "the quick brown fox ".repeat(5000);
const random = Uint8Array.from(
  { length: 70_000 },
  (_, i) => (Math.imul(i, 2654435761) >>> 13) & 255,
);

/** What a call gives: its bytes, or its error. */
const outcome = (f: () => unknown) => {
  try {
    const r = f() as any;
    if (r?.engine) return { bytes: hex(r.buffer), consumed: r.engine.bytesWritten };
    return ArrayBuffer.isView(r) ? hex(r as Uint8Array) : r;
  } catch (e: any) {
    return { name: e.name, code: e.code, errno: e.errno, message: e.message };
  }
};
const hex = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("hex");
const same = (f: (z: Zlib) => unknown) => {
  const node = outcome(() => f(real));
  expect(outcome(() => f(ours))).toEqual(node);
  return node;
};

describe("node:zlib in browsers", () => {
  it("has every export of Node.js's, and its constants", () => {
    expect(Object.keys(ours).filter((k) => k !== "default")).toEqual(
      expect.arrayContaining(Object.keys(real).filter((k) => k !== "default")),
    );
    expect(ours.constants).toMatchObject(real.constants);
    expect({ ...ours.codes }).toEqual({ ...(real as Zlib).codes });
  });

  it.each(modes)("%s: each reads what the other writes, at every level", (mode) => {
    for (const data of [text, random, "", new DataView(random.buffer, 5, 100), random.buffer])
      for (const level of [undefined, 0, 1, 6, 9]) {
        const input = typeof data === "string" ? Buffer.from(data) : (data as any);
        const plain = hex(
          ArrayBuffer.isView(input) ? (input as Uint8Array) : new Uint8Array(input),
        );
        const mine = (ours as Zlib)[`${mode}Sync`](data, { level });
        const node = (real as Zlib)[`${mode}Sync`](data, { level });
        expect(hex((real as Zlib)[`${back[mode]}Sync`](mine))).toBe(plain);
        expect(hex((ours as Zlib)[`${back[mode]}Sync`](node))).toBe(plain);
      }
  });

  const zipped = real.deflateSync("hello hello hello");
  const gz = (s: string) => real.gzipSync(s);
  it.each<[string, (z: Zlib) => unknown]>([
    ["truncated input", (z) => z.inflateSync(zipped.subarray(0, 5))],
    [
      "truncated input, finishFlush",
      (z) => z.inflateSync(zipped.subarray(0, 12), { finishFlush: 2 }),
    ],
    ["no input", (z) => z.inflateSync(new Uint8Array(0))],
    ["not zlib data", (z) => z.inflateSync("xxxx")],
    ["a wrong checksum", (z) => z.inflateSync(Buffer.from(zipped).fill(1, zipped.length - 1))],
    ["more than maxOutputLength", (z) => z.inflateSync(zipped, { maxOutputLength: 3 })],
    ["exactly maxOutputLength", (z) => z.inflateSync(zipped, { maxOutputLength: 17 })],
    [
      "info: the input consumed, not what follows it",
      (z) => z.inflateSync(Buffer.concat([zipped, zipped, Buffer.from("x")]), { info: true }),
    ],
    [
      "raw: the input consumed",
      (z) => z.inflateRawSync(Buffer.concat([real.deflateRawSync(text), zipped]), { info: true }),
    ],
    ["gzip members", (z) => z.gunzipSync(Buffer.concat([gz("a"), gz("b")]))],
    ["gzip padding", (z) => z.gunzipSync(Buffer.concat([gz("a"), Buffer.alloc(7)]))],
    ["gzip trailing garbage", (z) => z.gunzipSync(Buffer.concat([gz("a"), Buffer.from("junk")]))],
    ["unzip gzip", (z) => z.unzipSync(gz("q"))],
    ["unzip deflate", (z) => z.unzipSync(zipped)],
    ["a level out of range", (z) => z.deflateSync("a", { level: 77 })],
    ["crc32", (z) => z.crc32("more", z.crc32("some"))],
    [
      "a dictionary",
      (z) =>
        z.inflateSync(real.deflateSync("hello world", { dictionary: Buffer.from("hello") }), {
          dictionary: Buffer.from("hello"),
        }),
    ],
    [
      "a missing dictionary",
      (z) => z.inflateSync(real.deflateSync("hello world", { dictionary: Buffer.from("hello") })),
    ],
    [
      "a wrong dictionary",
      (z) =>
        z.inflateSync(real.deflateSync("hello world", { dictionary: Buffer.from("hello") }), {
          dictionary: Buffer.from("other"),
        }),
    ],
    [
      "a raw dictionary",
      (z) =>
        z.inflateRawSync(real.deflateRawSync("hello world", { dictionary: Buffer.from("hello") }), {
          dictionary: Buffer.from("hello"),
        }),
    ],
  ])("%s", (_name, f) => {
    expect(same(f)).toBeDefined();
  });

  it("refuses input that is no bytes", () => {
    expect(outcome(() => ours.deflateSync(5))).toMatchObject({
      name: "TypeError",
      code: "ERR_INVALID_ARG_TYPE",
    });
  });

  /** A stream's events and output, fed `chunks`. */
  const streamed = (make: (z: Zlib) => any, chunks: Uint8Array[]) => async (z: Zlib) => {
    const s = make(z);
    const events: unknown[] = [];
    const out: Uint8Array[] = [];
    s.on("data", (b: Uint8Array) => out.push(b));
    s.on("end", () => events.push("end"));
    s.on("error", (e: any) => events.push([e.code, e.errno, e.message]));
    const closed = new Promise((r) => s.on("close", r));
    for (const c of chunks) s.write(c);
    s.end();
    await closed;
    return { events, out: Buffer.concat(out).toString("hex"), bytesWritten: s.bytesWritten };
  };
  const split = (b: Uint8Array, n: number) =>
    Array.from({ length: Math.ceil(b.length / n) }, (_, i) => b.subarray(i * n, (i + 1) * n));
  it.each<[string, (z: Zlib) => any, Uint8Array[]]>([
    ["inflate in pieces", (z) => z.createInflate(), split(real.deflateSync(random), 1000)],
    [
      "inflate with what follows",
      (z) => z.createInflate(),
      split(Buffer.concat([zipped, zipped]), 5),
    ],
    ["inflate, cut short", (z) => z.createInflate(), [zipped.subarray(0, 5)]],
    ["inflate, no input", (z) => z.createInflate(), []],
    ["inflate, not zlib data", (z) => z.createInflate(), [Buffer.from("xxxx")]],
    [
      "gunzip, members in pieces",
      (z) => z.createGunzip(),
      split(Buffer.concat([gz("a"), gz("b")]), 21),
    ],
    ["unzip", (z) => z.createUnzip(), split(gz(text), 7)],
  ])("stream: %s", async (_name, make, chunks) => {
    const run = streamed(make, chunks);
    expect(await run(ours)).toEqual(await run(real));
  });

  it("stream: deflate in pieces, flushed on the way, piped", async () => {
    const d = ours.createDeflate({ level: 1 });
    const i = d.pipe(ours.createInflate() as any) as any;
    const out: Uint8Array[] = [];
    i.on("data", (b: Uint8Array) => out.push(b));
    d.write(Buffer.from("first "));
    await new Promise<void>((r) => d.flush(() => setTimeout(r, 20)));
    expect(Buffer.concat(out).toString()).toBe("first ");
    d.end(Buffer.from(text));
    await new Promise((r) => i.on("end", r));
    expect(Buffer.concat(out).toString()).toBe(`first ${text}`);
    expect(d.bytesWritten).toBe(6 + text.length);
  });

  it("callbacks, and an async iterator", async () => {
    const packed = await new Promise<Uint8Array>((ok, no) =>
      ours.gzip(text, (e, r) => (e ? no(e) : ok(r as Uint8Array))),
    );
    expect(real.gunzipSync(packed).toString()).toBe(text);
    const failed = await new Promise<any>((ok) => ours.inflate(packed, {}, (e) => ok(e)));
    expect(failed.code).toBe("Z_DATA_ERROR");
    const s = ours.createGunzip();
    s.end(packed);
    const out: Uint8Array[] = [];
    for await (const b of s) out.push(b as Uint8Array);
    expect(Buffer.concat(out).toString()).toBe(text);
  });

  it("is what a browser bundle's node:zlib is; Brotli says it is missing", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const entry = join(mkdtempSync(join(tmpdir(), "zlib-")), "worker.js");
    writeFileSync(
      entry,
      `import zlib, { deflateSync, inflateSync, brotliCompressSync } from "node:zlib";
       import { createInflate } from "zlib";
       export const text = inflateSync(deflateSync("in a bundle")).toString();
       export const same = zlib.createInflate === createInflate;
       export const brotli = (() => { try { brotliCompressSync("a"); } catch (e) { return e.message; } })();`,
    );
    const code = await bundleWorkerForBrowser(entry, { nodeCompat: true });
    const g = globalThis as Record<string, unknown>;
    g.__cellsGlobals ??= {};
    const m = await import(`data:text/javascript,${encodeURIComponent(code)}`);
    expect(m.text).toBe("in a bundle");
    expect(m.same).toBe(true);
    expect(m.brotli).toBe(
      "node:zlib.brotliCompressSync is not available in browsers (nodejs_compat)",
    );
  });
});
