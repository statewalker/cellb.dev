import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { loadProject } from "@statewalker/cellb/node";

const [data, format, out] = process.argv.slice(2);
const p = await loadProject(new URL("./project/", import.meta.url).pathname, {
  data,
  ...(format !== "default" ? { format } : {}),
});
if (p.unsupported.length) throw new Error(String(p.unsupported));
const r = await p.fetch(new Request("http://x/write"));
const answer = await r.json();
await p.close();
const files = {};
const walk = (d, rel = "") => {
  for (const n of readdirSync(d).sort()) {
    const full = join(d, n),
      path = rel ? `${rel}/${n}` : n;
    if (statSync(full).isDirectory()) walk(full, path);
    else files[path] = gzipSync(readFileSync(full), { level: 9 }).toString("base64");
  }
};
walk(data);
writeFileSync(out, JSON.stringify({ written: answer, files }, null, 1) + "\n");
console.log(format, answer, Object.keys(files));
