import { writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { celldBucket, memoryObjectStore, workerdBucket } from "@statewalker/cellb";
import { loadProject } from "@statewalker/cellb/node";

const [format, out, project = "project"] = process.argv.slice(2);
const store = memoryObjectStore();
const bucket =
  format === "workerd"
    ? workerdBucket(store, { node: "n1", scriptName: "fmt" })
    : celldBucket(store, { node: "n1" });
const p = await loadProject(new URL(`./${project}/`, import.meta.url).pathname, { bucket });
if (p.unsupported.length) throw new Error(String(p.unsupported));
const r = await p.fetch(new Request("http://x/write"));
const answer = await r.json();
await p.close();
const objects = {};
for (const key of await store.list("")) {
  const o = await store.get(key);
  objects[key] = {
    body: gzipSync(o.body, { level: 9 }).toString("base64"),
    ...(o.attrs ? { attrs: o.attrs } : {}),
  };
}
writeFileSync(out, JSON.stringify({ written: answer, objects }, null, 1) + "\n");
console.log(format, answer, Object.keys(objects));
