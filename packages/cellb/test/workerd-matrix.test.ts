import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { featureOf, matrixFile, renderMatrix } from "../conformance/workerd-matrix.js";
import { scenarios } from "../conformance/scenarios.js";

// docs/workerd-matrix.md is generated from the scenarios, the workerd serve recordings and the
// pinned differences, so a change to any of them must regenerate it
// (`npx tsx conformance/workerd-matrix.ts`).
describe("compatibility matrix", () => {
  it("is up to date", () => {
    expect(existsSync(matrixFile) && readFileSync(matrixFile, "utf8")).toBe(renderMatrix());
  });
  it("puts every scenario under a feature", () => {
    for (const name of Object.keys(scenarios)) expect(featureOf(name)).toBeTruthy();
  });
});
