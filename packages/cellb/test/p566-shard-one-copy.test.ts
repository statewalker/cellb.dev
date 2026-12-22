// statewalker/cellb.dev#566: a thread of startProjectShards ran an esbuild bundle of CellB while
// the project's Worker imports CellB's own files, so the thread held two copies of CellB's
// modules, and what one copy registers about an object the other did not see: an explicitly
// empty status text was lost on the way out. The thread now runs CellB's own module files.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadProject } from "../src/node.js";
import { startProjectShards } from "../src/project/node-shards.js";

const WORKER = `export default {
  async fetch(request) {
    const url = new URL(request.url);
    const init = { status: Number(url.searchParams.get("s")) };
    if (url.searchParams.has("t")) init.statusText = url.searchParams.get("t");
    const res = new Response("x", init);
    return url.searchParams.has("copy") ? new Response(res.body, res) : res;
  },
};
`;

const dir = mkdtempSync(join(tmpdir(), "p566-"));
writeFileSync(
  join(dir, "wrangler.jsonc"),
  JSON.stringify({ name: "p566", main: "index.js", compatibility_date: "2026-12-17" }),
);
writeFileSync(join(dir, "index.js"), WORKER);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const QUERIES = ["s=404", "s=404&t=", "s=200&t=", "s=404&t=&copy", "s=201&t=Made", "s=299"];

async function statuses(fetch: (r: Request) => Promise<Response>): Promise<string[]> {
  const out: string[] = [];
  for (const q of QUERIES) {
    const res = await fetch(new Request(`http://x/?${q}`));
    await res.arrayBuffer();
    out.push(`${res.status} ${JSON.stringify(res.statusText)}`);
  }
  return out;
}

describe("startProjectShards", () => {
  it("a thread answers as one runtime does: the Worker's empty status text is kept", async () => {
    const expected = [
      '404 "Not Found"',
      '404 ""',
      '200 ""',
      '404 ""',
      '201 "Made"',
      '299 "Successful"',
    ];
    const project = await loadProject(dir);
    try {
      expect(await statuses((r) => project.fetch(r))).toEqual(expected);
    } finally {
      await project.close();
    }
    const shards = await startProjectShards({ shards: 2, dir });
    try {
      // Ingress goes round robin: both threads answer.
      for (let i = 0; i < 2; i++) expect(await statuses((r) => shards.fetch(r))).toEqual(expected);
    } finally {
      await shards.close();
    }
    // A project loaded and two threads started: as p534's, 20 s for each of the two starts.
  }, 40_000);
});
