// Static assets' ETags as `workerd serve` gives them (server/services/assets/mod.rs `etag`):
// `"<Rust DefaultHasher of the path>-<size>-<mtime in ns>"`, in hex. The expected values are
// workerd serve's own answers (celld-examples/static-assets, its index.html of 261 bytes with
// mtime 1767225600.123456789; the conformance projects at 2026-01-01).
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type AssetFile,
  createAssets,
  sipHash13,
  workerdAssetEtag,
} from "../src/bindings/assets.js";
import { readAssetDirectory } from "../src/project/node-project.js";

const enc = (s: string) => new TextEncoder().encode(s);
const get = (path: string, headers: HeadersInit = {}) =>
  new Request(`http://x${path}`, { headers });

describe("P274 asset ETags as workerd serve's", () => {
  it("hashes as Rust's DefaultHasher (SipHash-1-3, keys 0)", () => {
    expect(sipHash13(new Uint8Array()).toString(16)).toBe("d1fba762150c532c");
    // `"/index.html".hash(&mut DefaultHasher::new())`: the bytes, then 0xFF.
    expect(sipHash13(new Uint8Array([...enc("/index.html"), 0xff])).toString(16)).toBe(
      "f11705f5580fc877",
    );
  });

  it("is the path's hash, the size and the mtime in ns", () => {
    expect(workerdAssetEtag("/index.html", 261, 1_767_225_600_123_456_789n)).toBe(
      "f11705f5580fc877-105-18867251f555cd15",
    );
    expect(workerdAssetEtag("/index.html", 39, 1_767_225_600_000_000_000n)).toBe(
      "f11705f5580fc877-27-18867251edfa0000",
    );
  });

  it("is served for a file with an mtime; a file without one keeps the SHA-256 of its bytes", async () => {
    const a = createAssets(
      new Map<string, AssetFile>([
        ["/index.html", { bytes: enc("x".repeat(261)), modified: 1_767_225_600_123_456_789n }],
        ["/plain.txt", enc("abc")],
      ]),
      {},
      false,
    );
    const r = (await a.route(get("/")))!;
    expect(r.headers.get("etag")).toBe('"f11705f5580fc877-105-18867251f555cd15"');
    expect((await a.route(get("/", { "if-none-match": r.headers.get("etag")! })))!.status).toBe(
      304,
    );
    expect((await a.route(get("/plain.txt")))!.headers.get("etag")).toBe(
      '"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"',
    );
  });

  it("takes a Node file's mtime to the nanosecond", () => {
    const dir = mkdtempSync(join(tmpdir(), "asset-times-"));
    try {
      writeFileSync(join(dir, "a.txt"), "a");
      utimesSync(join(dir, "a.txt"), 1_767_225_600, 1_767_225_600);
      expect(readAssetDirectory(dir).get("/a.txt")?.modified).toBe(1_767_225_600_000_000_000n);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
