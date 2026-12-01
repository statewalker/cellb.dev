import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { workerdNamespaceHash } from "../src/bucket/workerd-format.js";
import {
  createCellRuntime,
  DurableObject,
  memoryObjectStore,
  type ObjectStore,
  runInDurableObject,
  workerdBucket,
} from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";

class Sleeper extends DurableObject {
  static fired: { node: string; name?: string }[] = [];
  static node = "";
  async alarm() {
    Sleeper.fired.push({ node: Sleeper.node, name: this.ctx.id.name });
  }
}

type Stub = Parameters<typeof runInDurableObject>[0];
const node = (store: ObjectStore, name: string) => {
  const bucket = workerdBucket(store, { scriptName: "s", node: name, leaseTtlMs: 2_000 });
  const rt = createCellRuntime({
    worker: { Sleeper, default: {} },
    durableObjects: { SLEEPER: { className: "Sleeper" } },
    openSql: nodeSqliteOpener(mkdtempSync(join(tmpdir(), "p74-")), { pageCapture: true }),
    scriptName: "s",
    storage: bucket,
    wakePollMs: 100,
  });
  const ns = rt.env.SLEEPER as { getByName(n: string): Stub };
  return {
    rt,
    bucket,
    stub: (n: string) => ns.getByName(n),
    stop: async () => {
      await rt.close();
      await bucket.close();
    },
  };
};
const keys = async (store: ObjectStore, under: string) => store.list(under);
const until = async (ok: () => boolean, ms = 8_000) => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end; )
    await new Promise((r) => setTimeout(r, 50));
};

describe("P74 workerd's alarm index", () => {
  it("indexes an alarm under its node, with the object's name, before the commit is acknowledged", async () => {
    const store = memoryObjectStore();
    const a = node(store, "aaaa");
    const at = Date.now() + 60_000;
    await runInDurableObject(a.stub("alice"), async (_o, ctx) => {
      await ctx.storage.setAlarm(at);
    });
    const ns = await workerdNamespaceHash("s-Sleeper");
    const entries = await keys(store, "v1/alarms/aaaa/");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatch(
      new RegExp(`^v1/alarms/aaaa/[a-p][0-9a-f]+/${ns}/[0-9a-f]{64}/[a-p][0-9a-f]+$`),
    );
    expect(new TextDecoder().decode((await store.get(entries[0]))?.body)).toBe("alice");
    // Cleared: the entry goes at the next round.
    await runInDurableObject(a.stub("alice"), async (_o, ctx) => {
      await ctx.storage.deleteAlarm();
    });
    await a.bucket.durability?.wakes?.(["Sleeper"]);
    expect(await keys(store, "v1/alarms/aaaa/")).toEqual([]);
    await a.stop();
  });

  it("a surviving node adopts a stopped node's alarms and fires them, named", async () => {
    const store = memoryObjectStore();
    Sleeper.fired = [];
    const a = node(store, "aaaa");
    Sleeper.node = "aaaa";
    await runInDurableObject(a.stub("bob"), async (_o, ctx) => {
      await ctx.storage.setAlarm(Date.now() + 1_500);
    });
    await a.stop();
    // A's record stays, expired, while it holds index entries.
    expect(await store.get("v1/nodes/aaaa.json")).toBeDefined();

    Sleeper.node = "bbbb";
    const b = node(store, "bbbb");
    await until(() => Sleeper.fired.length > 0);
    expect(Sleeper.fired).toEqual([{ node: "bbbb", name: "bob" }]);
    // The entry moved under B, then went once the alarm had run.
    expect(await keys(store, "v1/alarms/aaaa/")).toEqual([]);
    // The handler's commit clears the alarm, then its entry goes at the next round.
    let left = ["?"];
    for (let i = 0; i < 40 && left.length; i++) {
      await b.bucket.durability?.wakes?.(["Sleeper"]);
      left = await keys(store, "v1/alarms/bbbb/");
      if (left.length) await new Promise((r) => setTimeout(r, 50));
    }
    expect(left).toEqual([]);
    await b.stop();
  });
});
