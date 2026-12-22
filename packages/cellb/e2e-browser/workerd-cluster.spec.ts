import { expect, type Page, test } from "@playwright/test";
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

// Live nodes of one workerd cluster on a RustFS bucket (statewalker/cellb.dev#269): CellB in
// Chromium tabs, which reach and serve the others through the page server's relay (/cluster:
// webrun-rpc ports over a WebSocket, piped to TCP; the browser keeps the cluster key), CellB on
// Node (TCP cluster port) and the real workerd. Every node is an entry point and every chain walks
// an Eulerian circuit of the owners, so each ordered pair of nodes calls object to object: stub
// calls with values of several kinds, HTTP with bodies, errors. Needs RustFS (WORKERD_INTEROP=1).

type Node = { get(path: string): Promise<string> };
type Hops = { trail: { name: string; where: string; runtime: string }[]; payload: unknown };

const hex = (n: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");

/** A closed walk over every ordered pair of `names` once (Hierholzer on the complete digraph). */
function eulerianCircuit(names: string[]): string[] {
  const out = new Map(names.map((n) => [n, names.filter((m) => m !== n)]));
  const stack = [names[0]];
  const circuit: string[] = [];
  while (stack.length) {
    const v = stack[stack.length - 1];
    const next = out.get(v)?.shift();
    if (next) stack.push(next);
    else circuit.push(stack.pop() as string);
  }
  return circuit.reverse(); // starts and ends at names[0]
}
/** The circuit started at its first visit of `name` (closed again at `name`). */
function startingAt(circuit: string[], name: string): string[] {
  const open = circuit.slice(0, -1);
  const k = open.indexOf(name);
  return [...open.slice(k), ...open.slice(0, k), name];
}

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

/**
 * A CellB node in a fresh tab: its runtime lives in the tab's worker until the test ends. Its
 * lease is `leaseTtlMs` (3 s by default): in a cluster with workerd, workerd's 20 s, as every
 * node of a cluster has one lease (the cluster cache's times follow it, as workerd's
 * `unsafeTimeDivisor` divides both).
 */
async function tabNode(
  page: Page,
  prefix: string,
  key: string,
  name: string,
  where: string,
  leaseTtlMs?: number,
) {
  await page.goto("/projects/");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const origin = new URL(page.url()).origin;
  const started = await page.evaluate((job) => (window as any).__startNode(job), {
    project: await bundleProjectForBrowser("cluster-calls"),
    scenario: "counter",
    paths: [`/place?path=${name}&where=${where}`],
    bucket: {
      endpoint: `${origin}/s3`,
      signAs: ENDPOINT,
      bucket: BUCKET,
      prefix,
      ...KEYS,
      node: hex(16),
      format: "workerd",
      cluster: { key, bridge: `${origin}/cluster` },
      leaseTtlMs,
    },
  });
  expect(started.ok, started.error).toBe(true);
  expect(JSON.parse(started.answers[0])).toMatchObject({ name, where, runtime: "cellb" });
  return {
    get: async (path: string) => {
      const r = await page.evaluate((p) => (window as any).__nodeGet(p), path);
      if (!r.ok) throw new Error(r.error);
      const [status, ...rest] = (r.text as string).split(" ");
      const text = rest.join(" ");
      if (status !== "200") throw new Error(`${where} ${path}: ${status} ${text}`);
      return text;
    },
    stop: () => page.evaluate(() => (window as any).__stopNode?.()).catch(() => {}),
  };
}

/** Every node enters a chain starting at every owner; every chain covers every ordered pair. */
async function callEverywhere(
  nodes: Record<string, Node>,
  where: Record<string, string>,
  runtime: (name: string) => string,
) {
  const circuit = eulerianCircuit(Object.keys(nodes));
  for (const [entry, node] of Object.entries(nodes))
    for (const first of Object.keys(nodes)) {
      const path = startingAt(circuit, first);
      const got = JSON.parse(
        await eventually(() => node.get(`/hop?path=${path.join(",")}`)),
      ) as Hops;
      expect(
        got.trail.map((t) => `${t.name}@${t.where}/${t.runtime}`),
        `entering at ${entry}`,
      ).toEqual(path.map((n) => `${n}@${where[n]}/${runtime(n)}`));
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
      const chain = path.map((n) => `${n}@${where[n]}`).join(" > ");
      expect(await node.get(`/fetch?path=${path.join(",")}`)).toBe(
        `201 ${path.at(-1)} start > ${chain}`,
      );
      expect(await node.get(`/fail?path=${path.join(",")}`)).toBe(
        `RangeError: refused by ${path.at(-1)}`,
      );
    }
}

/**
 * What any node stores in the Cache API, every node finds, replaced and deleted alike: one cache
 * across the cluster, each key held by one node (statewalker/cellb.dev#564).
 */
async function shareOneCache(nodes: Record<string, Node>) {
  const names = Object.keys(nodes);
  const keys = Array.from({ length: 16 }, (_, i) => `k${i}`);
  const by = (i: number) => names[i % names.length];
  // Until every node serves its keys (25 s after it registered) and every view has every node.
  await eventually(async () => {
    for (const k of keys) await nodes[names[0]].get(`/cache?k=${k}&v=probe`);
    for (const n of names)
      for (const k of keys) {
        const got = await nodes[n].get(`/cache?k=${k}`);
        if (got !== "hit probe") throw new Error(`${n} ${k}: ${got}`);
      }
  }, 90);
  for (const [i, k] of keys.entries()) await nodes[by(i)].get(`/cache?k=${k}&v=${k}-${by(i)}`);
  for (const n of names)
    for (const [i, k] of keys.entries())
      expect(await nodes[n].get(`/cache?k=${k}`), `${k} on ${n}`).toBe(`hit ${k}-${by(i)}`);
  for (const [i, k] of keys.entries())
    expect(await nodes[by(i + 1)].get(`/cache?k=${k}&delete`)).toBe("true");
  for (const n of names)
    for (const k of keys) expect(await nodes[n].get(`/cache?k=${k}`), `${k} on ${n}`).toBe("miss");
}

test.describe("CellB in Chromium tabs, CellB on Node and workerd call each other's objects", () => {
  test.beforeEach(async () => {
    const up =
      BUCKET &&
      (await fetch(`${ENDPOINT}/health`).then(
        (r) => r.ok,
        () => false,
      ));
    test.skip(!up, "needs RustFS (WORKERD_INTEROP=1)");
  });

  test("two tabs call each other's objects, both ways", async ({ page, context }) => {
    test.setTimeout(120_000);
    const prefix = `bb${Date.now().toString(36)}`;
    const key = clusterKey();
    const a = await tabNode(page, prefix, key, "a", "tab-1");
    const b = await tabNode(await context.newPage(), prefix, key, "b", "tab-2");
    try {
      await callEverywhere({ a, b }, { a: "tab-1", b: "tab-2" }, () => "cellb");
    } finally {
      await b.stop();
      await a.stop();
    }
  });

  test("every runtime calls every other, entering at every node", async ({ page, context }) => {
    test.setTimeout(300_000);
    const dir = conformanceProject("cluster-calls");
    const prefix = `wc${Date.now().toString(36)}`;
    const key = clusterKey();
    const w = await workerd(dir, prefix, key);
    const c = await cellb(dir, prefix, 20_000, 30_000, key, { scriptName: "cluster-calls" });
    const where = { w: "workerd", c: "cellb-node", b: "chromium-tab-1", d: "chromium-tab-2" };
    try {
      const b = await tabNode(page, prefix, key, "b", where.b, 20_000);
      const d = await tabNode(await context.newPage(), prefix, key, "d", where.d, 20_000);
      try {
        await w.get(`/place?path=w&where=${where.w}`);
        await c.get(`/place?path=c&where=${where.c}`);
        await callEverywhere({ w, c, b, d }, where, (n) => (n === "w" ? "workerd" : "cellb"));
        await shareOneCache({ w, c, b, d });
      } finally {
        await d.stop();
        await b.stop();
      }
    } finally {
      await c.stop();
      await w.stop();
    }
  });
});
