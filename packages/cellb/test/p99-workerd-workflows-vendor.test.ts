import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error — a script, not typed
import { COMMIT, header, sha256, unwrap } from "../scripts/vendor-workerd-workflows.mjs";

// vendor/workerd-workflows/workflows.js is workerd's Workflows engine unchanged: unwrapped, it is
// the file whose SHA-256 PROVENANCE records (scripts/vendor-workerd-workflows.mjs).
const dir = join(__dirname, "../vendor/workerd-workflows");
const provenance = readFileSync(join(dir, "PROVENANCE"), "utf8");
const field = (name: string) => new RegExp(`^${name}\\s+(\\S+)$`, "m").exec(provenance)?.[1];

describe("P99 workerd's Workflows engine, vendored", () => {
  it("is the upstream file, unchanged, at the pinned commit", () => {
    const hash = field("sha256") as string;
    expect(field("commit")).toBe(COMMIT);
    const vendored = readFileSync(join(dir, "workflows.js"), "utf8");
    expect(vendored.startsWith(header(hash))).toBe(true);
    expect(sha256(unwrap(vendored.slice(header(hash).length)))).toBe(hash);
  });

  it("is the engine of the workerd release cellb records with", () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf8"));
    expect(provenance).toContain(`v${pkg.devDependencies.workerd}`);
  });
});
