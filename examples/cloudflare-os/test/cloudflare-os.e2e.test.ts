// The runners end to end, against a Cloudflare OS checkout (scripts/checkout.ts, or
// CLOUDFLARE_OS_DIR); skipped without one. Each run builds what it needs, so the first takes minutes.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const EXAMPLE = resolve(import.meta.dirname, "..");
const checkout = resolve(process.env.CLOUDFLARE_OS_DIR ?? join(EXAMPLE, ".cloudflare-os"));
const present = existsSync(join(checkout, "packages", "workshop-backend", "wrangler.jsonc"));
const run = (script: string, ...args: string[]) =>
  promisify(execFile)(
    process.execPath,
    ["--experimental-async-context-frame", join(EXAMPLE, "scripts", script), "--smoke", ...args],
    {
      cwd: EXAMPLE,
      maxBuffer: 64 << 20,
      timeout: 15 * 60_000,
    },
  ).then(
    ({ stdout }) => stdout,
    (error: { stdout?: string }) => error.stdout ?? String(error),
  );

// The installed CellB: 0.21.1 stops at the first workspace (#387); later versions pass.
const cellbVersion: string = JSON.parse(
  readFileSync(createRequire(import.meta.url).resolve("@statewalker/cellb/package.json"), "utf8"),
).version;
const cellbStopsAtWorkspace = cellbVersion === "0.21.1";

describe.skipIf(!present)("Cloudflare OS, offline", () => {
  it(
    "on workerd: an Access user's chat turn runs executeCode, through the AI Gateway stand-in",
    async () => {
      const out = await run("run-workerd.ts", "--access", "--gateway");
      expect(out).toContain("signed in as alice (alice@example.com)");
      expect(out).toMatch(/gateway calls: [1-9]/);
      expect(out).toContain("SMOKE OK");
    },
    20 * 60_000,
  );

  it.skipIf(cellbStopsAtWorkspace)(
    "on CellB: an Access user's chat turn runs executeCode, through the AI Gateway stand-in",
    async () => {
      const out = await run("run-cellb.ts", "--access", "--gateway");
      expect(out).toContain("signed in as alice (alice@example.com)");
      expect(out).toMatch(/gateway calls: [1-9]/);
      expect(out).toContain("SMOKE OK");
    },
    20 * 60_000,
  );

  it.runIf(cellbStopsAtWorkspace)(
    "on CellB 0.21.1: signs up and adds the model, then stops at the first workspace (#387)",
    async () => {
      const out = await run("run-cellb.ts");
      expect(out).toContain("added the scripted model");
      expect(out).toContain("SMOKE FAILED");
    },
    20 * 60_000,
  );
});
