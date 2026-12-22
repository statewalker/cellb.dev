import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadProject } from "../src/node.js";

// Loaded code that imports `cloudflare:workers` by a computed specifier gets its own module, as
// on workerd: the runtime's classes, and the `env` its WorkerCode gave (no other binding).
describe("P07l a computed import of cloudflare:workers in loaded code", () => {
  const expected = { names: ["TAG"], tag: "loaded", classes: true };
  it.each([
    ["in the Worker's realm", false],
    ["with a data directory (facets of loaded code in their isolate)", true],
  ])(
    "%s",
    async (_name, withData) => {
      const data = withData ? mkdtempSync(join(tmpdir(), "computed-import-")) : undefined;
      const loaded = await loadProject(join(__dirname, "fixtures/loaded-computed-import"), {
        data,
      });
      const get = async (path: string) => {
        const text = await (await loaded.fetch(new Request(`http://x${path}`))).text();
        try {
          return JSON.parse(text);
        } catch {
          return text;
        }
      };
      try {
        expect(await get("/")).toEqual(expected);
        expect(await get("/facet")).toEqual(expected);
      } finally {
        await loaded.close();
      }
    },
    60_000,
  );
});
