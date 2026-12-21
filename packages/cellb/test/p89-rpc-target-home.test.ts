import { describe, expect, it } from "vitest";
import { RpcTarget } from "../src/core/durable-object.js";
import { createCellRuntime, DurableObject } from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";

// On workerd an RpcTarget belongs to the I/O context it was sent from: a call on its stub runs
// there, so the target may read cursors of the Durable Object that made it, whoever calls it.

type Ns = { getByName(name: string): unknown };
type Sql = { exec(q: string, ...b: unknown[]): { toArray(): Record<string, unknown>[] } };

class Rows extends RpcTarget {
  #sql: Sql;
  constructor(sql: Sql) {
    super();
    this.#sql = sql;
  }
  narrow() {
    return new Rows(this.#sql);
  }
  async rows() {
    await Promise.resolve();
    return this.#sql.exec("SELECT v FROM t ORDER BY v").toArray();
  }
}

class Owner extends DurableObject {
  #sql = this.ctx.storage.sql as unknown as Sql;
  constructor(...args: ConstructorParameters<typeof DurableObject>) {
    super(...args);
    this.#sql.exec("CREATE TABLE IF NOT EXISTS t (v INTEGER)");
    this.#sql.exec("INSERT INTO t VALUES (1), (2)");
  }
  target() {
    return new Rows(this.#sql);
  }
  async callBack(cb: { rows(): Promise<unknown[]> }) {
    return await cb.rows();
  }
}

class Caller extends DurableObject {
  #sql = this.ctx.storage.sql as unknown as Sql;
  async viaResult() {
    const owner = (this.env as { OWNER: Ns }).OWNER.getByName("o") as unknown as {
      target(): Promise<Rows>;
    };
    const t = await owner.target();
    return await t.rows();
  }
  async viaNested() {
    const owner = (this.env as { OWNER: Ns }).OWNER.getByName("o") as unknown as {
      target(): Promise<Rows>;
    };
    const t = await owner.target();
    const narrowed = await t.narrow();
    return await narrowed.rows();
  }
  async viaArgument() {
    this.#sql.exec("CREATE TABLE IF NOT EXISTS t (v INTEGER)");
    this.#sql.exec("INSERT INTO t VALUES (7)");
    const owner = (this.env as { OWNER: Ns }).OWNER.getByName("o") as unknown as {
      callBack(t: Rows): Promise<unknown[]>;
    };
    return await owner.callBack(new Rows(this.#sql));
  }
}

async function withRuntime(fn: (env: Record<string, Ns>) => Promise<void>) {
  const rt = createCellRuntime({
    worker: { Owner, Caller, default: {} },
    durableObjects: { OWNER: { className: "Owner" }, CALLER: { className: "Caller" } },
    openSql: nodeSqliteOpener(),
  });
  try {
    await fn(rt.env as Record<string, Ns>);
  } finally {
    await rt.close();
  }
}

describe("P89 an RpcTarget's calls run in the Durable Object that sent it", () => {
  it("a target another object returned reads that object's SQL", () =>
    withRuntime(async (env) => {
      const caller = env.CALLER.getByName("c") as unknown as { viaResult(): Promise<unknown[]> };
      expect(await caller.viaResult()).toEqual([{ v: 1 }, { v: 2 }]);
    }));

  it("a target a target's method returned reads its object's SQL", () =>
    withRuntime(async (env) => {
      const caller = env.CALLER.getByName("c") as unknown as { viaNested(): Promise<unknown[]> };
      expect(await caller.viaNested()).toEqual([{ v: 1 }, { v: 2 }]);
    }));

  it("a target passed as an argument reads its sender's SQL", () =>
    withRuntime(async (env) => {
      const caller = env.CALLER.getByName("c") as unknown as {
        viaArgument(): Promise<unknown[]>;
      };
      expect(await caller.viaArgument()).toEqual([{ v: 7 }]);
    }));
});
