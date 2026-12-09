import { describe, expect, it } from "vitest";
import {
  DurableObjectNamespace,
  localEndpoint,
  runInDurableObject,
} from "../src/core/namespace.js";
import type { ObjectHost } from "../src/core/object-host.js";

// statewalker/cellb.dev#393 (review of #411): `[restore]` runs through runInDurableObject. For a
// cell not open yet, it must wait for room in the store (the OPFS pool) before it opens the
// cell, as stub calls and fetches do.
describe("runInDurableObject waits for room before opening the cell", () => {
  it("does not open the host until the store's room promise settles", async () => {
    let roomMade = false;
    let release!: () => void;
    const room = new Promise<void>((r) => {
      release = () => {
        roomMade = true;
        r();
      };
    });
    const host = () => {
      if (!roomMade) throw new Error("store is full");
      return {
        deliver: async (fn: (i: unknown) => unknown) => fn("instance"),
      } as unknown as ObjectHost;
    };
    const ns = new DurableObjectNamespace("k", () => localEndpoint(host, () => room));
    const result = runInDurableObject(ns.get(ns.idFromName("a")), (i) => `ran in ${i}`);
    setTimeout(release, 10);
    await expect(result).resolves.toBe("ran in instance");
  });
});
