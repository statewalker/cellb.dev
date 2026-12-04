import { describe, expect, it } from "vitest";
import { parseServeArgs } from "../src/node.js";

// `cellb serve --migrate-from` (statewalker/cellb.dev#325).
describe("P91 cellb serve --migrate-from", () => {
  it("takes the Worker's URL from the flag or CELLB_MIGRATE_WORKER_URL, and the token from WORKER_MIGRATOR_TOKEN", () => {
    const env = { CELLD_BUCKET: "cells", WORKER_MIGRATOR_TOKEN: "t" };
    expect(
      parseServeArgs(["--migrate-from", "https://app.example.workers.dev"], env).migrateFrom,
    ).toEqual({ workerUrl: "https://app.example.workers.dev", token: "t" });
    expect(
      parseServeArgs([], { ...env, CELLB_MIGRATE_WORKER_URL: "https://w.dev" }).migrateFrom,
    ).toEqual({ workerUrl: "https://w.dev", token: "t" });
    expect(parseServeArgs([], env).migrateFrom).toBeUndefined();
  });

  it("refuses to migrate without the token", () => {
    expect(() =>
      parseServeArgs(["--migrate-from", "https://w.dev"], { CELLD_BUCKET: "cells" }),
    ).toThrow(/WORKER_MIGRATOR_TOKEN/);
  });
});
