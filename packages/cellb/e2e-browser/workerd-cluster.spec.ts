import { expect, test } from "@playwright/test";
import { bundleProjectForBrowser } from "../conformance/browser-bundle.ts";
import {
  BUCKET,
  cellb,
  clusterKey,
  conformanceProject,
  ENDPOINT,
  KEYS,
  workerd,
} from "../e2e/workerd-interop.ts";

// Three live nodes of one workerd cluster on a RustFS bucket (statewalker/cellb.dev#269): the real
// workerd, CellB on Node (TCP cluster port), and CellB IN CHROMIUM, which reaches and serves the
// others through the page server's relay (/cluster: WebSockets piped to TCP; the browser keeps
// the cluster key). Each node is an entry point and each chain walks an Eulerian circuit of the
// three owners, so every ordered pair of runtimes calls object to object: stub calls with values
// of several kinds, HTTP with bodies, errors. Needs RustFS (WORKERD_INTEROP=1); skipped otherwise.

const WHERE = { w: "workerd", c: "cellb-node", b: "cellb-chromium" } as const;
type Name = keyof typeof WHERE;
const CIRCUIT: Name[] = ["w", "c", "b", "w", "b", "c"];
const rotate = (k: number) => [...CIRCUIT.slice(k), ...CIRCUIT.slice(0, k), CIRCUIT[k]];
const hex = (n: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");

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

test.describe("workerd, CellB on Node and CellB in Chromium call each other's objects", () => {
  test.beforeEach(async () => {
    const up =
      BUCKET &&
      (await fetch(`${ENDPOINT}/health`).then(
        (r) => r.ok,
        () => false,
      ));
    test.skip(!up, "needs RustFS (WORKERD_INTEROP=1)");
  });

  test("every runtime calls every other, entering at every node", async ({ page }) => {
    test.setTimeout(240_000);
    const dir = conformanceProject("cluster-calls");
    const prefix = `wc${Date.now().toString(36)}`;
    const key = clusterKey();
    const w = await workerd(dir, prefix, key);
    const c = await cellb(dir, prefix, 20_000, 30_000, key, { scriptName: "cluster-calls" });
    await page.goto("/projects/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    const origin = new URL(page.url()).origin;
    const project = await bundleProjectForBrowser("cluster-calls");
    try {
      const started = await page.evaluate((job) => (window as any).__startNode(job), {
        project,
        scenario: "counter",
        paths: [`/place?path=b&where=${WHERE.b}`],
        bucket: {
          endpoint: `${origin}/s3`,
          signAs: ENDPOINT,
          bucket: BUCKET,
          prefix,
          ...KEYS,
          node: hex(16),
          format: "workerd",
          cluster: { key, bridge: `${origin}/cluster` },
        },
      });
      expect(started.ok, started.error).toBe(true);
      expect(JSON.parse(started.answers[0])).toMatchObject({ name: "b", runtime: "cellb" });
      const b = {
        get: async (path: string) => {
          const r = await page.evaluate((p) => (window as any).__nodeGet(p), path);
          if (!r.ok) throw new Error(r.error);
          const [status, ...rest] = (r.text as string).split(" ");
          const text = rest.join(" ");
          if (status !== "200") throw new Error(`chromium ${path}: ${status} ${text}`);
          return text;
        },
      };
      await w.get(`/place?path=w&where=${WHERE.w}`);
      await c.get(`/place?path=c&where=${WHERE.c}`);
      const nodes = { w, c, b };

      for (const [entry, node] of Object.entries(nodes))
        for (let k = 0; k < 3; k++) {
          const path = rotate(k);
          const got = JSON.parse(
            await eventually(() => node.get(`/hop?path=${path.join(",")}`)),
          ) as {
            trail: { name: string; where: string; runtime: string }[];
            payload: unknown;
          };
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
          const chain = path.map((n) => `${n}@${WHERE[n]}`).join(" > ");
          expect(await node.get(`/fetch?path=${path.join(",")}`)).toBe(
            `201 ${path.at(-1)} start > ${chain}`,
          );
          expect(await node.get(`/fail?path=${path.join(",")}`)).toBe(
            `RangeError: refused by ${path.at(-1)}`,
          );
        }
    } finally {
      await page.evaluate(() => (window as any).__stopNode?.()).catch(() => {});
      await c.stop();
      await w.stop();
    }
  });
});
