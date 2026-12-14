// The entry of the worker threads that run loaded Workers on Node (statewalker/cellb.dev#463):
// the published package ships it bundled (`scripts/build.mjs`), so a process starts its isolates
// without running esbuild first (~120 ms at every start); from the sources it is bundled at run
// time, as before.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  bundleIsolateEntry,
  ISOLATE_ENTRY_BUNDLE,
  prebuiltIsolateEntry,
} from "../src/project/isolate-entry.js";

describe("the isolate entry", () => {
  it("is the bundle beside the isolate modules when the package build wrote one", () => {
    const dir = mkdtempSync(join(tmpdir(), "cellb-isolate-dir-"));
    expect(prebuiltIsolateEntry(dir)).toBeUndefined();
    writeFileSync(join(dir, ISOLATE_ENTRY_BUNDLE), "export {};");
    expect(prebuiltIsolateEntry(dir)).toBe(join(dir, ISOLATE_ENTRY_BUNDLE));
  });

  it("bundles the isolate's Node entry into one ES module", async () => {
    const out = join(mkdtempSync(join(tmpdir(), "cellb-isolate-out-")), ISOLATE_ENTRY_BUNDLE);
    await bundleIsolateEntry(out);
    const text = readFileSync(out, "utf8");
    // One file: no relative import of cellb's own modules is left.
    expect(text).not.toMatch(/from\s+["']\.{1,2}\//);
    expect(text.length).toBeGreaterThan(1_000);
  });

  it("is shipped by the package build", () => {
    const script = readFileSync(join(import.meta.dirname, "../scripts/build.mjs"), "utf8");
    expect(script).toMatch(/bundleIsolateEntry\(/);
  });

  it("names each package build (BUILD_ID): its prepared code is kept apart from another build's", () => {
    const script = readFileSync(join(import.meta.dirname, "../scripts/build.mjs"), "utf8");
    expect(script).toMatch(/BUILD_ID/);
  });
});
