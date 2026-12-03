import { describe, expect, it } from "vitest";
import { shardOf } from "../src/core/shard.js";
import { shardOfCellFile } from "../src/project/browser-fragment-handovers.js";

// statewalker/cellb.dev#261: an exported cell database goes back to the pool of the shard that
// owns it when a browser fragment host imports it.

describe("P90 the shard of an exported cell database", () => {
  const id = "9f".repeat(32);
  it("an object's database goes to shardOf(id)", () => {
    for (const shards of [1, 2, 3, 7])
      expect(shardOfCellFile(`Fragment_${id}.sqlite`, shards)).toBe(shardOf(id, shards));
    expect(shardOfCellFile(`My_Class_${id}.sqlite`, 7)).toBe(shardOf(id, 7));
  });
  it("the runtime's own databases of shard N go to N, others to shard 0", () => {
    expect(shardOfCellFile("__cellb_s1_cron.sqlite", 2)).toBe(1);
    expect(shardOfCellFile("__cellb_s5_cron.sqlite", 2)).toBe(0);
    expect(shardOfCellFile("__cellb_cron.sqlite", 4)).toBe(0);
    expect(shardOfCellFile("other.sqlite", 4)).toBe(0);
  });
});
