import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { commonJsModule } from "../src/bindings/cjs-module.js";

// A Worker Loader's `{ cjs }` module runs as workerd runs CommonJS: a sloppy-mode function of
// `module`, `exports` and `require`, which only `new Function` builds from source. A page whose
// Content Security Policy has no 'unsafe-eval' (cellb.dev's own: its site kit allows none) forbids
// that: there the module runs as a strict-mode function in the ES module itself, which is what
// nearly every CommonJS module needs, rather than throwing EvalError (statewalker/cellb.dev#274,
// wd-worker-loader's `moduleTypes` on the site).
const dir = mkdtempSync(join(tmpdir(), "cjs-without-eval-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

async function evaluate(text: string): Promise<Record<string, unknown>> {
  const file = join(dir, `m${++n}.mjs`);
  writeFileSync(file, text);
  return import(pathToFileURL(file).href);
}

const GREET = `
  exports.first = 1; // on the first exports object, which is also \`this\`
  module.exports = {
    greet: function (name) { return "Hello from CommonJS, " + name; },
    self: this,
  };
  exports.second = 2; // on the first object too: module.exports was replaced
`;

describe("P274 CommonJS modules where the realm cannot compile functions", () => {
  it("never builds a function from source", () => {
    const text = commonJsModule(GREET, "cjs.cjs", undefined, { compileFunctions: false });
    expect(text).not.toMatch(/\bnew Function\b/);
  });

  it("gives module.exports as the default export, with this = module.exports", async () => {
    const ns = await evaluate(
      commonJsModule(GREET, "cjs.cjs", undefined, { compileFunctions: false }),
    );
    const exported = ns.default as { greet(n: string): string; self: unknown };
    expect(exported.greet("Alice")).toBe("Hello from CommonJS, Alice");
    expect(exported.self).toEqual({ first: 1, second: 2 });
    expect(Object.keys(exported)).toEqual(["greet", "self"]);
    // workerd's CommonJS module has one export, its default (statewalker/cellb.dev#562).
    expect(Object.keys(ns)).toEqual(["default"]);
  });

  it("keeps exports and a return at the top level", async () => {
    const source = `
      exports.a = 1;
      if (exports.a) return;
      exports.b = 2;`;
    const ns = await evaluate(
      commonJsModule(source, "x.cjs", undefined, { compileFunctions: false }),
    );
    expect(ns.default).toEqual({ a: 1 });
  });

  it("refuses, with the reason, a module strict mode cannot parse", async () => {
    const text = commonJsModule("with (Math) module.exports = max(1, 2);", "old.cjs", undefined, {
      compileFunctions: false,
    });
    await expect(evaluate(text)).rejects.toThrow(
      "old.cjs: a CommonJS module that strict mode cannot parse needs 'unsafe-eval'",
    );
  });

  it("builds the sloppy-mode function where the realm can (Node), as workerd runs CommonJS", async () => {
    const ns = await evaluate(commonJsModule("with (Math) module.exports = max(1, 2);", "old.cjs"));
    expect(ns.default).toBe(2);
  });
});
