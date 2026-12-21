import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";

// A Worker Loader's modules as workerd reads them (api/worker-loader.c++): a `data` module's
// default export is its bytes as an ArrayBuffer; a string module is ES module source only under a
// `.js` name (`.ts`, `.tsx` and `.jsx` get a pointer to @cloudflare/worker-bundler), and an
// object names exactly one kind (statewalker/cellb.dev#274: wd-worker-loader, judged by workerd).
async function load(modules: string): Promise<unknown> {
  const dir = mkdtempSync(join(tmpdir(), "loader-modules-"));
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "s",
      main: "index.js",
      compatibility_date: "2026-01-01",
      worker_loaders: [{ binding: "LOADER" }],
    }),
  );
  writeFileSync(
    join(dir, "index.js"),
    `export default { async fetch(req, env) {
      const w = env.LOADER.get("m", () => (${modules}));
      try { return await w.getEntrypoint().fetch("http://w/"); }
      catch (e) { return Response.json({ name: e.name, message: e.message }); }
    } };`,
  );
  const { runtime } = await loadNodeProject(dir, {
    openSql: nodeSqliteOpener(),
    files: new MemFilesApi(),
  });
  try {
    return await (await runtime.fetch(new Request("http://s/"))).json();
  } finally {
    await runtime.close();
  }
}

const MAIN = `"import data from './bytes.dat'; export default { fetch() { return Response.json({ type: Object.prototype.toString.call(data), text: new TextDecoder().decode(data) }); } };"`;
const PREFIX =
  "Module name must end with '.js' or '.py' (or the content must be an object indicating the type explicitly). Got: ";

describe("P274 Worker Loader modules", () => {
  it("gives a data module's bytes as an ArrayBuffer", async () => {
    expect(
      await load(`{ compatibilityDate: "2026-01-01", mainModule: "main.js",
        modules: { "main.js": ${MAIN}, "bytes.dat": { data: new TextEncoder().encode("hi there") } } }`),
    ).toEqual({ type: "[object ArrayBuffer]", text: "hi there" });
  }, 30_000);

  it("points TypeScript at worker-bundler", async () => {
    expect(
      await load(`{ compatibilityDate: "2026-01-01", mainModule: "main.ts",
        modules: { "main.ts": "export default { fetch() { return new Response('ok'); } };" } }`),
    ).toEqual({
      name: "TypeError",
      message: `${PREFIX}main.ts. If you're trying to load TypeScript, bundle it first with '@cloudflare/worker-bundler' and pass the generated JavaScript modules.`,
    });
  }, 30_000);

  it("refuses a string module of another name", async () => {
    expect(
      await load(`{ compatibilityDate: "2026-01-01", mainModule: "main.js",
        modules: { "main.js": "export default { fetch() { return new Response('ok'); } };", "notes.txt": "hi" } }`),
    ).toEqual({ name: "TypeError", message: `${PREFIX}notes.txt` });
  }, 30_000);

  it("takes a compiled WebAssembly.Module as a module", async () => {
    expect(
      await load(`{ compatibilityDate: "2026-01-01", mainModule: "main.js",
        modules: {
          "main.js": "import m from './m.wasm'; export default { fetch() { return Response.json({ isModule: m instanceof WebAssembly.Module, exports: WebAssembly.Module.exports(m).length }); } };",
          "m.wasm": new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
        } }`),
    ).toEqual({ isModule: true, exports: 0 });
  }, 30_000);

  it("refuses data that is no buffer", async () => {
    expect(
      await load(`{ compatibilityDate: "2026-01-01", mainModule: "main.js",
        modules: { "main.js": "export default { fetch() { return new Response('ok'); } };", "d.bin": { data: "abc" } } }`),
    ).toEqual({
      name: "TypeError",
      message:
        "Incorrect type for the 'data' field on 'Module': the provided value is not of type 'ArrayBuffer or ArrayBufferView'.",
    });
  }, 30_000);

  it("refuses a module of two kinds", async () => {
    expect(
      await load(`{ compatibilityDate: "2026-01-01", mainModule: "main.js",
        modules: { "main.js": { js: "export default {};", text: "x" } } }`),
    ).toEqual({
      name: "TypeError",
      message:
        "Each module must contain exactly one of 'js', 'cjs', 'text', 'data', 'json', 'py', or 'wasm'. Module 'main.js' contained 2 properties.",
    });
  }, 30_000);
});
