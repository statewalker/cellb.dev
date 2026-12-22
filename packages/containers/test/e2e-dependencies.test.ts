// The e2e pages' Vite server (e2e-browser/vite.config.ts) on a cold cache, as on CI: every module
// the pages and their workers can import is requested as a browser requests it, and none of the
// dependencies they reach may be found only then. Vite pre-bundles the dependencies its startup
// scan finds, and the ones listed in optimizeDeps.include; it does not scan CellB (excluded: its
// modules find their workers and .wasm next to them), so what CellB imports must be listed. A
// dependency found later makes Vite bundle again, and when that changes chunks a worker has
// already imported, the worker's next import fails (504 Outdated Optimize Dep) and it never
// answers: the capabilities test's Durable Object waited 180 s that way (statewalker/cellb.dev#593).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "vite";
import { expect, it } from "vitest";

/** What transformed code names as modules: imports, chunks, `new URL(...)` of workers. */
const MODULE_URL = /["']((?:\.{0,2}\/)[^"'\s]*?\.[mc]?[jt]sx?(?:\?[^"'\s]*)?)["']/g;

it("knows every dependency of the e2e pages and their workers once it has scanned", async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "e2e-dependencies-"));
  const server = await createServer({
    configFile: join(import.meta.dirname, "../e2e-browser/vite.config.ts"),
    cacheDir,
    logLevel: "silent",
    server: { port: 0 },
  });
  try {
    await server.listen();
    const optimizer = server.environments.client.depsOptimizer;
    if (!optimizer) throw new Error("no dependency optimizer");
    await optimizer.init();
    await optimizer.scanProcessing;
    const dependencies = () => [
      ...Object.keys(optimizer.metadata.discovered),
      ...Object.keys(optimizer.metadata.optimized),
    ];
    const scanned = new Set(dependencies());

    const origin = (server.resolvedUrls?.local[0] ?? "").replace(/\/$/, "");
    const page = await (await fetch(`${origin}/`)).text();
    const queue = [...page.matchAll(/<script[^>]*\bsrc="([^"]+)"/g)].map(
      (m) => new URL(m[1], `${origin}/`).pathname,
    );
    const requested = new Set<string>();
    while (queue.length > 0) {
      const url = queue.shift() as string;
      if (requested.has(url)) continue;
      requested.add(url);
      const res = await fetch(origin + url);
      const code = await res.text();
      if (!res.ok || !res.headers.get("content-type")?.includes("javascript")) continue;
      for (const m of code.matchAll(MODULE_URL)) {
        const next = new URL(m[1], origin + url);
        if (next.origin === origin) queue.push(next.pathname + next.search);
      }
    }

    // The walk reached every worker the server scans, and CellB's modules.
    const workers = (server.config.optimizeDeps.entries as string[]).filter(
      (e) => e !== "index.html",
    );
    for (const worker of workers)
      expect(
        [...requested].some((u) => u.startsWith(`/${worker}?worker_file`)),
        worker,
      ).toBe(true);
    expect([...requested].some((u) => u.includes("/packages/cellb/src/project/"))).toBe(true);
    expect(dependencies().filter((d) => !scanned.has(d))).toEqual([]);
  } finally {
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
