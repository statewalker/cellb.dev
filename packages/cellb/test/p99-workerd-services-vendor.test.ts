import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error — a script, not typed
import { COMMIT, MODULES, header, sha256, unwrap } from "../scripts/vendor-workerd-services.mjs";

// vendor/workerd-services/{kv,queues,cron}.js are workerd serve's KV, Queues and cron services
// unchanged:
// unwrapped, each is the file whose SHA-256 PROVENANCE records (scripts/vendor-workerd-services.mjs).
const dir = join(__dirname, "../vendor/workerd-services");
const provenance = readFileSync(join(dir, "PROVENANCE"), "utf8");

describe("P99 workerd serve's KV, Queues and cron services, vendored", () => {
  for (const m of Object.values(MODULES) as { path: string; file: string }[])
    it(`${m.file} is the upstream file, unchanged, at the pinned commit`, () => {
      expect(provenance).toContain(`commit  ${COMMIT}`);
      const hash = new RegExp(`^file\\s+${m.path}\\nsha256\\s+(\\S+)$`, "m").exec(provenance)?.[1];
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      const vendored = readFileSync(join(dir, m.file), "utf8");
      expect(vendored.startsWith(header(m, hash))).toBe(true);
      expect(sha256(unwrap(m, vendored.slice(header(m, hash as string).length)))).toBe(hash);
    });

  it("are the services of the workerd release cellb records with", () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf8"));
    expect(provenance).toContain(`v${pkg.devDependencies.workerd}`);
  });
});
