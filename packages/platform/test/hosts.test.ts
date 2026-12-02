// statewalker/cellb.dev#255: the end-to-end hosts start on a port the OS gives, not a random one
// that may be in use (EADDRINUSE), and the error a taken port gives is the one startHost retries on.
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { freePort, startHost } from "../scripts/hosts.mjs";

/** A Worker that answers "ok", in a folder of its own. */
function hello(): string {
  const dir = mkdtempSync(join(tmpdir(), "hosts-test-"));
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({ name: "hello", main: "worker.js", compatibility_date: "2025-06-01" }),
  );
  writeFileSync(join(dir, "worker.js"), 'export default { fetch: () => new Response("ok") };');
  return dir;
}
const listen = (port: number) =>
  new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });

describe("end-to-end hosts' ports", () => {
  it("freePort gives a port nothing listens on", async () => {
    const port = await freePort();
    expect(port).toBeGreaterThan(0);
    (await listen(port)).close();
  });

  it("a taken port fails with EADDRINUSE; with no port given, the host starts on a free one", async () => {
    const busy = await listen(0);
    const port = (busy.address() as { port: number }).port;
    await expect(startHost("cellb", hello(), { port, timeoutMs: 30_000 })).rejects.toThrow(
      /EADDRINUSE/,
    );
    busy.close();
    const host = await startHost("cellb", hello(), { timeoutMs: 30_000 });
    try {
      expect(await (await fetch(host.url)).text()).toBe("ok");
    } finally {
      await host.stop();
    }
  }, 90_000);
});
