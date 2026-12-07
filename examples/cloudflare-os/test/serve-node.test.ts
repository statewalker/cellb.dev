import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { serveNode, workerCloseCode } from "../src/serve-node.ts";

// A browser leaving the page closes its WebSocket with 1001. The Worker's WebSocket.close()
// accepts only 1000 or 3000-4999 (as the Web API's, and CellB's), and a throw in the bridge's `ws`
// handler ended the whole server.
describe("serveNode's WebSocket bridge", () => {
  it("passes a client's 1001 close to the Worker as 1000", async () => {
    const closed: number[] = [];
    const worker = {
      accept() {},
      send() {},
      addEventListener() {},
      close(code: number) {
        if (code !== 1000 && (code < 3000 || code > 4999))
          throw new DOMException(`${code} is not a valid close code`, "InvalidAccessError");
        closed.push(code);
      },
    };
    // A Response's status is read-only and cannot be 101: the answer is a plain object.
    const served = await serveNode(
      async () => ({ status: 101, webSocket: worker, text: async () => "" }) as unknown as Response,
    );
    try {
      const client = new WebSocket(served.url.replace("http", "ws"));
      await new Promise((ok, fail) => client.once("open", ok).once("error", fail));
      client.close(1001, "going away");
      await new Promise((ok) => client.once("close", ok));
      await expect.poll(() => closed).toEqual([1000]);
    } finally {
      await served.close();
    }
  });

  it("keeps the codes the Worker accepts", () => {
    expect([1000, 1001, 1005, 3000, 4999, 5000, undefined].map(workerCloseCode)).toEqual([
      1000, 1000, 1000, 3000, 4999, 1000, 1000,
    ]);
  });
});
