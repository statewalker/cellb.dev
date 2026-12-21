import { writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { startProjectShards } from "@statewalker/cellb/node";
import { MemFilesApi } from "@statewalker/webrun-files-mem";

// What `startProjectShards({ shards, dir, files })` of CellB 0.29.0 left in its FilesApi (the
// cells' LTX log, in celld's layout) after one `GET /write` of `project`.
const [out, project = "kv-queue", shards = "2"] = process.argv.slice(2);
const files = new MemFilesApi();
const app = await startProjectShards({
  shards: Number(shards),
  dir: new URL(`./${project}/`, import.meta.url).pathname,
  files,
});
const r = await app.fetch(new Request("http://x/write"));
const answer = await r.json();
await app.close();
const all = {};
for await (const e of files.list("/", { recursive: true }))
  if (e.kind === "file") {
    const chunks = [];
    for await (const c of files.read(e.path)) chunks.push(c);
    all[e.path] = gzipSync(Buffer.concat(chunks), { level: 9 }).toString("base64");
  }
writeFileSync(out, `${JSON.stringify({ written: answer, files: all }, null, 1)}\n`);
console.log(answer, Object.keys(all));
