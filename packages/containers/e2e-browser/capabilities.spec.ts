// ctx.container's `capabilities` in Chromium (e2e-browser/pages/capabilities.ts): files as FilesApi
// mounts, fetch and rpc through the outbound intercepts, on Wasmer and Lifo, each engine in a Web
// Worker; then a Durable Object of a built project starting its container with them.
import { expect, type Page, test } from "@playwright/test";

async function open(page: Page) {
  page.on("pageerror", (e) => console.log("pageerror:", e.message));
  await page.goto("/");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
}

for (const [runtime, readOnlyErrno] of [
  ["wasmer", "EPERM"],
  ["lifo", "EROFS"],
] as const) {
  test(`${runtime}: files, fetch and rpc capabilities; no network without fetch`, async ({
    page,
  }) => {
    await open(page);
    const r = await page.evaluate((rt) => (window as any).__capabilities(rt), runtime);
    expect(r.supported).toEqual(["files", "fetch", "rpc"]);
    // files: both mounts registered while the container ran, released after it
    expect(r.mounted).toBe(2);
    expect(r.released).toBe(0);
    expect(r.files).toEqual({
      in: "hello from the host",
      list: ["in.txt", "out.txt"],
      lib: "a layer",
      libWrite: readOnlyErrno,
    });
    expect(r.written).toBe("written by the guest");
    expect(r.ops).toContain("read /in.txt");
    expect(r.ops).toContain("write /out.txt");
    expect(r.layerUnchanged).toBe(true);
    // fetch: HTTP and HTTPS, any host
    expect(r.http).toBe("200 gateway saw GET http://example.org/a?x=1");
    expect(r.https).toBe("200 gateway saw POST https://api.example.com/b");
    expect(r.seen).toHaveLength(2);
    // no fetch: no network
    expect(r.none).toMatch(/^ERR/);
    expect(r.noneTls).toMatch(/^ERR/);
    // rpc: its hostname, over HTTP and HTTPS; nothing else
    expect(r.rpc).toBe('200 {"result":5}');
    expect(r.rpcTls).toBe('200 {"result":2}');
    expect(r.rpcHidden).toMatch(/^404 /);
    expect(r.rpcOther).toMatch(/^ERR/);
  });

  test(`${runtime}: a Durable Object starts its container with capabilities`, async ({ page }) => {
    await open(page);
    const r = await page.evaluate((rt) => (window as any).__capabilitiesProject(rt), runtime);
    expect(r.error).toBeUndefined();
    expect(r.unsupported).toEqual([]);
    expect(r.body.exitCode, r.body.stderr).toBe(0);
    expect(r.body.stdout.trim()).toBe("done");
    expect(r.body.capabilities).toEqual(["files", "fetch", "rpc"]);
    expect(r.body.out).toBe("from the cell | a | gateway saw GET https://example.org/x");
    expect(r.body.ops).toContain("read /in.txt");
    expect(r.body.ops).toContain("write /out.txt");
  });
}
