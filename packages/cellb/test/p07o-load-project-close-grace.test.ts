// loadProject passes `closeGraceMs` to the project's runtime (statewalker/cellb.dev#459): close()
// waits that long, not the default 2 s, for an event that never ends.
import { loadProject } from "@statewalker/cellb/node";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, test } from "vitest";

const encoder = new TextEncoder();
const WORKER = `import { DurableObject } from "cloudflare:workers";
export class Box extends DurableObject {
  async fetch() {
    return new Promise(() => {}); // an event in flight until the runtime closes
  }
}
export default { fetch: (req, env) => env.BOX.getByName("b").fetch(req) };
`;
const CONFIG = {
  name: "stuck-box",
  main: "index.js",
  compatibility_date: "2026-01-01",
  durable_objects: { bindings: [{ name: "BOX", class_name: "Box" }] },
  migrations: [{ tag: "v1", new_sqlite_classes: ["Box"] }],
};

describe("loadProject: closeGraceMs", () => {
  test("close() waits the given grace for an event in flight", async () => {
    const files = new MemFilesApi();
    await files.write("/index.js", [encoder.encode(WORKER)]);
    await files.write("/wrangler.json", [encoder.encode(JSON.stringify(CONFIG))]);
    const p = await loadProject(files, { closeGraceMs: 50 });
    // Never answered: the object ignores the request's signal, which close() aborts.
    void p.fetch(new Request("http://localhost/")).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 50)); // the object's event has started
    const began = Date.now();
    await p.close();
    expect(Date.now() - began).toBeLessThan(1_000);
  });
});
