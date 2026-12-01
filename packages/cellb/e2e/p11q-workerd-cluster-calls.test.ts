import { describe, expect, it } from "vitest";
import {
  cellb,
  clusterKey,
  conformanceProject,
  enabled,
  relayServer,
  workerd,
} from "./workerd-interop.js";

// Calls between objects that different live nodes of one cluster own (statewalker/cellb.dev#269):
// a workerd instance, CellB on Node over TCP, and CellB through the relay a socketless node uses
// (the browser's code, on Node's WebSocket). Every node is an entry point, and every chain walks
// an Eulerian circuit of the three owners, so each ordered pair of runtimes calls object to
// object: stub calls with values of several kinds, HTTP with bodies, errors.
// e2e-browser/workerd-cluster.spec.ts runs the relayed node in Chromium.

const WHERE = { w: "workerd", c: "cellb-tcp", r: "cellb-relay" } as const;
type Name = keyof typeof WHERE;
const CIRCUIT: Name[] = ["w", "c", "r", "w", "r", "c"]; // every ordered pair once, then back
const rotate = (k: number) => [...CIRCUIT.slice(k), ...CIRCUIT.slice(0, k), CIRCUIT[k]];
type Hops = { trail: { name: string; where: string; runtime: string }[]; payload: unknown };

/** Retries until routed: workerd learns of a node at its next listing of node records. */
async function eventually<T>(f: () => Promise<T>, seconds = 30): Promise<T> {
  let last: unknown;
  for (let i = 0; i < seconds; i++) {
    try {
      return await f();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
  throw last;
}

describe.skipIf(!enabled)("P11q calls between workerd and CellB (TCP, relayed) objects", () => {
  it("every runtime calls every other, entering at every node", async () => {
    const dir = conformanceProject("cluster-calls");
    const prefix = `p11q-${Math.random().toString(36).slice(2, 8)}`;
    const key = clusterKey();
    const relay = await relayServer();
    const w = await workerd(dir, prefix, key);
    const c = await cellb(dir, prefix, 20_000, 30_000, key, { scriptName: "cluster-calls" });
    const r = await cellb(dir, prefix, 20_000, 30_000, key, {
      scriptName: "cluster-calls",
      relay: relay.url,
    });
    const nodes = { w, c, r };
    try {
      for (const [name, where] of Object.entries(WHERE))
        expect(
          JSON.parse(await nodes[name as Name].get(`/place?path=${name}&where=${where}`)),
        ).toMatchObject({ name, where, runtime: name === "w" ? "workerd" : "cellb" });

      for (const [entry, node] of Object.entries(nodes))
        for (let k = 0; k < 3; k++) {
          const path = rotate(k);
          const got = JSON.parse(
            await eventually(() => node.get(`/hop?path=${path.join(",")}`)),
          ) as Hops;
          expect(
            got.trail.map((t) => `${t.name}@${t.where}/${t.runtime}`),
            `entering at ${entry}`,
          ).toEqual(path.map((n) => `${n}@${WHERE[n]}/${n === "w" ? "workerd" : "cellb"}`));
          expect(got.payload).toEqual({
            map: {
              map: [
                ["k", 1],
                [2, { set: ["x", null] }],
              ],
            },
            date: "1970-01-01T00:00:00.000Z",
            bytes: { bytes: [1, 2, 3, 250] },
            nested: {
              a: [1, "two", null, { deep: true }],
              big: { bigint: String(2n ** 70n) },
              f: -0.5,
            },
          });
          // HTTP object to object along the same circuit, and an error back through it.
          const chain = path.map((n) => `${n}@${WHERE[n]}`).join(" > ");
          expect(await node.get(`/fetch?path=${path.join(",")}`)).toBe(
            `201 ${path.at(-1)} start > ${chain}`,
          );
          expect(await node.get(`/fail?path=${path.join(",")}`)).toBe(
            `RangeError: refused by ${path.at(-1)}`,
          );
        }
    } finally {
      await r.stop();
      await c.stop();
      await w.stop();
      await relay.close();
    }
  }, 300_000);
});
