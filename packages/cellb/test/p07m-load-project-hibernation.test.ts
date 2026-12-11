// loadProject passes `hibernateAfterMs` to the project's runtime (statewalker/cellb.dev#435):
// tuned, an idle object is evicted on that timeout; `false` keeps it in memory.
import { loadProject } from "@statewalker/cellb/node";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, test } from "vitest";

const encoder = new TextEncoder();
const WORKER = `import { DurableObject } from "cloudflare:workers";
let built = 0;
export class Box extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    built++;
  }
  async fetch() {
    return new Response(String(built));
  }
}
export default { fetch: (req, env) => env.BOX.getByName("b").fetch(req) };
`;
const CONFIG = {
  name: "sleepy-box",
  main: "index.js",
  compatibility_date: "2026-01-01",
  durable_objects: { bindings: [{ name: "BOX", class_name: "Box" }] },
  migrations: [{ tag: "v1", new_sqlite_classes: ["Box"] }],
};

async function project(hibernateAfterMs: number | false) {
  const files = new MemFilesApi();
  await files.write("/index.js", [encoder.encode(WORKER)]);
  await files.write("/wrangler.json", [encoder.encode(JSON.stringify(CONFIG))]);
  return loadProject(files, { hibernateAfterMs });
}
const built = async (p: Awaited<ReturnType<typeof project>>) =>
  (await p.fetch(new Request("http://localhost/"))).text();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("loadProject: hibernateAfterMs", () => {
  test("a tuned timeout evicts the idle object, and the next request builds it again", async () => {
    const p = await project(1_000);
    try {
      expect(await built(p)).toBe("1");
      await sleep(2_300); // idle ≥ 1 s at a sweep (every second)
      expect(await built(p)).toBe("2");
    } finally {
      await p.close();
    }
  });

  test("false keeps the object in memory", async () => {
    const p = await project(false);
    try {
      expect(await built(p)).toBe("1");
      await sleep(2_300);
      expect(await built(p)).toBe("1");
    } finally {
      await p.close();
    }
  });
});
