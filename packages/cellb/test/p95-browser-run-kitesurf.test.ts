import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";

// statewalker/cellb.dev#416 against real Kitesurf. Runs when KITESURF_ENDPOINT names its CDP
// endpoint, e.g. the Docker image (`docker run -p 127.0.0.1:8787:8787 ghcr.io/cloudflare/kitesurf`)
// and KITESURF_ENDPOINT=ws://127.0.0.1:8787/devtools/browser. The Worker speaks CDP as
// @cloudflare/puppeteer does: a page target, a flattened session, and the PDF through a stream.
const endpoint = process.env.KITESURF_ENDPOINT;

const WORKER = `
export default {
  async fetch(request, env) {
    const HOST = "https://fake.host";
    const { sessionId } = await (await env.BROWSER.fetch(HOST + "/v1/devtools/browser?keep_alive=10000", { method: "POST" })).json();
    const ws = (await env.BROWSER.fetch(HOST + "/v1/devtools/browser/" + sessionId, { headers: { Upgrade: "websocket" } })).webSocket;
    ws.accept();
    let next = 0;
    const waiting = new Map();
    ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.id) waiting.get(m.id)?.(m); });
    const send = (method, params = {}, session) => new Promise((resolve, reject) => {
      const id = ++next;
      waiting.set(id, (m) => (m.error ? reject(new Error(method + ": " + m.error.message)) : resolve(m.result)));
      ws.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }));
    });
    const version = await send("Browser.getVersion");
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId: page } = await send("Target.attachToTarget", { targetId, flatten: true });
    const { frameTree } = await send("Page.getFrameTree", {}, page);
    await send("Page.setDocumentContent", { frameId: frameTree.frame.id, html: "<h1 id=t>Kitesurf on CellB</h1>" }, page);
    const title = (await send("Runtime.evaluate", { expression: "document.getElementById('t').textContent", returnByValue: true }, page)).result.value;
    const { stream } = await send("Page.printToPDF", { transferMode: "ReturnAsStream" }, page);
    let pdf = "";
    for (;;) {
      const r = await send("IO.read", { handle: stream }, page);
      pdf += r.base64Encoded ? atob(r.data) : r.data;
      if (r.eof) break;
    }
    await send("IO.close", { handle: stream }, page);
    await send("Browser.close");
    return Response.json({ product: version.product, title, pdf: pdf.slice(0, 5), size: pdf.length });
  },
};
`;

describe.skipIf(!endpoint)("P95 Browser Run on real Kitesurf", () => {
  it("drives a page and prints it to PDF", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p95k-"));
    writeFileSync(join(dir, "index.js"), WORKER);
    writeFileSync(
      join(dir, "wrangler.json"),
      JSON.stringify({ name: "p95k", main: "index.js", browser: { binding: "BROWSER" } }),
    );
    const p = await loadNodeProject(dir, {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
      browser: { endpoint: endpoint as string },
    });
    try {
      const r = await (await p.runtime.fetch(new Request("http://w/"))).json();
      expect(r.product).toMatch(/Chrome|Kitesurf/);
      expect(r.title).toBe("Kitesurf on CellB");
      expect(r.pdf).toBe("%PDF-");
      expect(r.size).toBeGreaterThan(500);
    } finally {
      await p.runtime.close();
    }
  }, 60_000);
});
