import { linkSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { replaceFile } from "../scripts/cellb-shims.ts";

describe("replaceFile", () => {
  it("leaves other hard links (pnpm's store, other CellB versions) unchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "cellb-shims-"));
    const file = join(dir, "cloudflare-workers.js");
    const other = join(dir, "other-version.js");
    writeFileSync(file, "original");
    linkSync(file, other);
    replaceFile(file, "patched");
    expect(readFileSync(file, "utf8")).toBe("patched");
    expect(readFileSync(other, "utf8")).toBe("original");
  });
});
