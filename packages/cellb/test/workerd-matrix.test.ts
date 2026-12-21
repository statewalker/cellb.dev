import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  flagTableFile,
  parseCompatFlags,
  readCapnpCopy,
  renderFlagTableModule,
  STATUS,
} from "../conformance/compat-flags.js";
import { scenarios } from "../conformance/scenarios.js";
import { featureOf, matrixFile, renderMatrix } from "../conformance/workerd-matrix.js";

describe("compatibility matrix", () => {
  it("is up to date", () => {
    expect(existsSync(matrixFile) && readFileSync(matrixFile, "utf8")).toBe(renderMatrix());
  });
  it("puts every scenario under a feature", () => {
    for (const name of Object.keys(scenarios)) expect(featureOf(name)).toBeTruthy();
  });
});

// The page's "Compatibility flags": workerd's flags (conformance/workerd-compat-flags.capnp) and
// CellB's status for each (conformance/compat-flags.ts), statewalker/cellb.dev#274.
describe("compatibility flags", () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf8")) as {
    devDependencies: Record<string, string>;
  };

  it("are the pinned workerd's, copied verbatim", () => {
    const copy = readCapnpCopy();
    // A new workerd: copy its src/workerd/io/compatibility-date.capnp under a new header (the
    // release and `git rev-parse v<release>:<path>`), then give each new flag a status.
    expect(copy.release).toBe(pkg.devDependencies.workerd);
    expect(copy.path).toBe("src/workerd/io/compatibility-date.capnp");
    expect(copy.actualBlob).toBe(copy.blob);
  });

  it("give every flag of the copy a status, and no other name one", () => {
    const names = parseCompatFlags().map((f) => f.enable);
    expect(names.length).toBeGreaterThan(200);
    expect(names.filter((n) => !STATUS[n])).toEqual([]);
    expect(Object.keys(STATUS).filter((n) => !names.includes(n))).toEqual([]);
  });

  it("say what differs, and name the code that honours a flag", () => {
    for (const [name, s] of Object.entries(STATUS)) {
      expect(s.note, name).toBeTruthy();
      if (s.status === "differs")
        expect(s.as !== undefined || s.newProjects !== undefined, name).toBe(true);
      else expect(s.as === undefined && s.newProjects === undefined, name).toBe(true);
      expect(!!s.code?.length, name).toBe(s.status === "honoured");
      for (const ref of s.code ?? []) {
        const [file, id] = ref.split("#");
        const path = join(__dirname, "..", file);
        expect(existsSync(path), ref).toBe(true);
        expect(
          new RegExp(`\\b(function|const|let|class)\\s+${id}\\b`).test(readFileSync(path, "utf8")),
          ref,
        ).toBe(true);
      }
    }
  });

  it("are compiled from the table the copy gives", () => {
    expect(readFileSync(flagTableFile, "utf8")).toBe(renderFlagTableModule());
  });
});
