import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { chromium } from "@playwright/test";
import { bundleWorkerForBrowser } from "@statewalker/cellb/node";
import { createServer } from "vite";

// What `browserProjectRuntime({ bucket: { ltx, node } })` of CellB 0.29.0 left in Chromium's
// OPFS after one `GET /write` of `project`: the cells' LTX directory (`ltx`) and the project's
// files directory (`files`: the KV values over 1 MiB), each file's path from its directory.
const [out, project = "kv-queue"] = process.argv.slice(2);
const dir = new URL(`./${project}/`, import.meta.url).pathname;
const config = JSON.parse(readFileSync(join(dir, "wrangler.jsonc"), "utf8"));
const code = await bundleWorkerForBrowser(join(dir, config.main));

// The page: a module worker that runs the project on 0.29's browser runtime, then reads OPFS.
// Beside this script, so that its imports find the packages installed here.
const root = mkdtempSync(new URL("./.browser-", import.meta.url).pathname);
writeFileSync(
  join(root, "index.html"),
  `<!doctype html><meta charset="utf-8"><body><script type="module">
  window.__run = (job) => new Promise((resolve) => {
    const w = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = (e) => { resolve(e.data); w.terminate(); };
    w.onerror = (e) => resolve({ ok: false, error: e.message });
    w.postMessage(job, [port2]);
  });
  document.body.dataset.ready = String(crossOriginIsolated);
</script></body>`,
);
writeFileSync(
  join(root, "worker.js"),
  `import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { browserProjectRuntime } from "@statewalker/cellb/browser";
const b64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
async function dump(handle, path, out) {
  for await (const [name, h] of handle.entries()) {
    if (h.kind === "directory") await dump(h, path + "/" + name, out);
    else out[path + "/" + name] = b64(new Uint8Array(await (await h.getFile()).arrayBuffer()));
  }
  return out;
}
self.onmessage = async (e) => {
  const reply = (v) => e.ports[0].postMessage(v);
  const { config, code, ltx, filesDir } = e.data;
  try {
    const sqlite3 = await sqlite3InitModule({ print() {}, printErr() {} });
    const host = await browserProjectRuntime({
      config, code: { bundle: code }, sqlite3, pool: "cells-029", filesDir,
      bucket: { ltx, node: "n1" },
    });
    let answer;
    try {
      answer = await (await host.runtime.fetch(new Request("http://browser/write"))).json();
    } finally {
      await host.close();
    }
    const opfs = await navigator.storage.getDirectory();
    reply({
      ok: true,
      answer,
      ltx: await dump(await opfs.getDirectoryHandle(ltx), "", {}),
      files: await dump(await opfs.getDirectoryHandle(filesDir), "", {}),
    });
  } catch (err) {
    reply({ ok: false, error: String(err?.stack ?? err) });
  }
};
`,
);
// Its directory goes at the end, whatever happens.
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
const server = await createServer({
  root,
  configFile: false,
  logLevel: "warn",
  // 0.29's runtime starts its LTX store worker from its own dist/ (new URL(…, import.meta.url)):
  // served as it is, not pre-bundled; SQLite WASM finds its .wasm beside its module.
  // Its CommonJS dependencies are.
  optimizeDeps: {
    noDiscovery: true,
    include: ["assert", "buffer", "events", "path-browserify", "util"].map(
      (d) => `@statewalker/cellb > ${d}`,
    ),
    exclude: ["@statewalker/cellb", "@sqlite.org/sqlite-wasm"],
  },
  worker: { format: "es" },
  server: {
    port: 0,
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
    fs: { strict: false },
  },
});
await server.listen();
const url = server.resolvedUrls.local[0];
// PW_CHROMIUM: a Chrome binary of one's own (Playwright's own Chromium otherwise).
const browser = await chromium.launch(
  process.env.PW_CHROMIUM
    ? {
        executablePath: process.env.PW_CHROMIUM,
        args: ["--no-sandbox", "--disable-gpu", "--no-zygote"],
      }
    : {},
);
try {
  const page = await browser.newPage();
  page.on("console", (m) => console.log(`[page] ${m.text()}`));
  await page.goto(url);
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const r = await page.evaluate((job) => window.__run(job), {
    config,
    code,
    ltx: "ltx-029",
    filesDir: "files-029",
  });
  if (!r.ok) throw new Error(r.error);
  const gz = (o) =>
    Object.fromEntries(
      Object.entries(o).map(([k, b]) => [
        k,
        gzipSync(Buffer.from(b, "base64"), { level: 9 }).toString("base64"),
      ]),
    );
  writeFileSync(
    out,
    `${JSON.stringify({ written: r.answer, ltx: gz(r.ltx), files: gz(r.files) }, null, 1)}\n`,
  );
  console.log(r.answer, Object.keys(r.ltx), Object.keys(r.files));
} finally {
  await browser.close();
  await server.close();
}
