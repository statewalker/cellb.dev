import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AlarmScheduler } from "../src/core/alarms.js";
import type { LoadedProject, MovedObjects } from "../src/node.js";
import { loadProject } from "../src/node.js";

// Moving a chosen set of objects between two running hosts (statewalker/statewalker-root#1218).
const project = join(__dirname, "fixtures/object-moves");

const running = new Set<LoadedProject>();
const newDir = () => mkdtempSync(join(tmpdir(), "p1217-"));
async function start(data = newDir()) {
  const p = await loadProject(project, { data, format: "workerd", closeGraceMs: 100 });
  running.add(p);
  const call = async (name: string, method: string, ...args: unknown[]) => {
    const res = await p.fetch(
      new Request(`http://x/${name}/${method}`, { method: "POST", body: JSON.stringify(args) }),
    );
    return res.json();
  };
  const stop = async () => {
    running.delete(p);
    await p.close();
  };
  return { data, moves: p.runtime.moves, runtime: p.runtime, call, stop };
}
type Host = Awaited<ReturnType<typeof start>>;
afterEach(async () => {
  for (const p of running) await p.close();
  running.clear();
});

const notes = (name: string) => ({ binding: "NOTES", name });
/** The whole move, its data as it arrives over a wire. */
async function move(id: string, from: Host, to: Host, names: string[], more: object[] = []) {
  const moved = structuredClone(
    await from.moves.stop(id, [...names.map(notes), ...(more as never[])], { to: "there" }),
  );
  await to.moves.receive(moved);
  await from.moves.handOver(id);
  await to.moves.open(id);
  return moved;
}

describe("P1217 moving chosen objects between running hosts", () => {
  it("moves them with their facets; the others of both hosts go on", async () => {
    const [a, b] = [await start(), await start()];
    await a.call("alice", "add", "one");
    expect(await a.call("alice", "part")).toBe(1);
    await a.call("bob", "add", "bob's");
    await b.call("carol", "add", "carol's");
    await move("m1", a, b, ["alice"]);
    expect(await b.call("alice", "add", "two")).toEqual(["one", "two"]);
    expect(await b.call("alice", "part")).toBe(2);
    expect(await a.call("bob", "list")).toEqual(["bob's"]);
    expect(await b.call("carol", "list")).toEqual(["carol's"]);
    const { error } = await a.call("alice", "list");
    expect(error).toMatch(
      /^ObjectMovedError: Durable Object Notes\/[0-9a-f]{64} was moved to there$/,
    );
  }, 60_000);

  it("moves a facet whose class was loaded, which its isolate lets go", async () => {
    const loader = join(__dirname, "../conformance/projects/isolation-api");
    const [a, b] = await Promise.all(
      [newDir(), newDir()].map(async (data) => {
        const p = await loadProject(loader, { data, format: "workerd" });
        running.add(p);
        return p;
      }),
    );
    const probe = async (p: LoadedProject) => {
      const { a, b } = await (await p.fetch(new Request("http://x/facet"))).json();
      return [a.n, b.n];
    };
    expect(await probe(a)).toEqual([1, 2]);
    const { moves } = a.runtime;
    await b.runtime.moves.receive(await moves.stop("m1", [{ binding: "HOLDER", name: "h" }]));
    await moves.handOver("m1");
    await b.runtime.moves.open("m1");
    expect(await probe(b)).toEqual([3, 4]);
  }, 60_000);

  it("a due alarm fires on the target with no call, and not on the source", async () => {
    const [a, b] = [await start(), await start()];
    await a.call("alice", "later", 400);
    await move("m1", a, b, ["alice"]);
    // Its database tells, with no call to the object.
    const dir = join(b.data, "object-moves-Notes");
    const [file] = readdirSync(dir).filter((f) => /^[0-9a-f]{64}\.sqlite$/.test(f));
    const inFile = () => {
      const db = new DatabaseSync(join(dir, file), { readOnly: true });
      try {
        return db.prepare("SELECT text FROM notes").all();
      } finally {
        db.close();
      }
    };
    expect(inFile()).toEqual([]);
    await vi.waitFor(() => expect(inFile()).toEqual([{ text: "alarm of alice" }]), 5_000);
    await new Promise((r) => setTimeout(r, 300));
    await a.stop();
    const source = await start(a.data);
    await source.moves.takeBack("m1");
    await vi.waitFor(async () =>
      expect(await source.call("alice", "list")).toEqual(["alarm of alice"]),
    );
  }, 60_000);

  it("a Workflow stopped between two steps goes on, each step once", async () => {
    const [a, b] = [await start(), await start()];
    await a.call("workflow", "start", "job", { log: "alice", pause: 1500 });
    await vi.waitFor(async () => expect(await a.call("alice", "list")).toEqual(["first"]));
    await vi.waitFor(async () =>
      expect((await a.call("workflow", "status", "job")).status).toBe("waiting"),
    );
    await move("m1", a, b, ["alice"], [{ workflow: "export", instance: "job" }]);
    await vi.waitFor(
      async () => expect(await b.call("alice", "list")).toEqual(["first", "second"]),
      5_000,
    );
    await vi.waitFor(async () =>
      expect(await b.call("workflow", "status", "job")).toMatchObject({
        status: "complete",
        output: "done",
      }),
    );
  }, 60_000);

  it("a Workflow stopped in a step goes on at once: the step runs again", async () => {
    const [a, b] = [await start(), await start()];
    await a.call("workflow", "start", "job", { log: "alice", pause: 50 });
    await move("m1", a, b, ["alice"], [{ workflow: "export", instance: "job" }]);
    // No call reaches the instance: its own alarm is minutes away.
    await vi.waitFor(
      async () => expect((await b.call("alice", "list")).at(-1)).toBe("second"),
      5_000,
    );
  }, 60_000);

  it("an open that fails in the middle can only be repeated, alarms included", async () => {
    const [a, b] = [await start(), await start()];
    await a.call("alice", "add", "one");
    await a.call("alice", "later", 300);
    await a.call("bob", "add", "bob's");
    const moved = await a.moves.stop("m1", [notes("alice"), notes("bob")]);
    await b.moves.receive(moved);
    await a.moves.handOver("m1");
    // Bob's file cannot be written.
    const bob = `${moved.objects[1].cellKey.split("/")[1]}.sqlite`;
    const obstacle = join(b.data, "object-moves-Notes", bob);
    mkdirSync(obstacle);
    await expect(b.moves.open("m1")).rejects.toThrow();
    expect((await b.call("alice", "list")).error).toMatch(/is being moved/);
    await expect(b.moves.cancel("m1")).rejects.toThrow(/cannot be cancelled: it is opening/);
    rmdirSync(obstacle);
    // Then the alarm index fails once.
    const set = vi.spyOn(AlarmScheduler.prototype, "set").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await expect(b.moves.open("m1")).rejects.toThrow(/disk full/);
    set.mockRestore();
    await b.stop();
    const again = await start(b.data);
    expect((await again.moves.open("m1")).state).toBe("opened");
    expect(await again.call("bob", "list")).toEqual(["bob's"]);
    await vi.waitFor(async () =>
      expect(await again.call("alice", "list")).toEqual(["one", "alarm of alice"]),
    );
  }, 60_000);

  it("a host that ends right after an open or a takeBack still has the alarms at its next start", async () => {
    const [a, b] = [await start(), await start()];
    await a.call("alice", "later", 60_000);
    const alarms = (h: Host) => {
      const db = new DatabaseSync(join(h.data, "object-moves-Notes", "metadata.sqlite"), {
        readOnly: true,
      });
      try {
        return db.prepare("SELECT actor_name FROM _cf_ALARM").all();
      } finally {
        db.close();
      }
    };
    // The process ends once the new state is committed: nothing after it runs.
    const dies = async (h: Host, step: () => Promise<unknown>) => {
      const set = AlarmScheduler.prototype.set;
      let calls = 0;
      const spy = vi.spyOn(AlarmScheduler.prototype, "set").mockImplementation(function (
        this: AlarmScheduler,
        ...args
      ) {
        if (++calls > 1) throw new Error("the process ended");
        return set.apply(this, args);
      });
      await expect(step()).rejects.toThrow(/the process ended/);
      spy.mockRestore();
      expect(alarms(h)).toEqual([{ actor_name: "alice" }]);
    };
    await b.moves.receive(await a.moves.stop("m1", [notes("alice")]));
    await a.moves.handOver("m1");
    expect(alarms(a)).toEqual([]);
    await dies(b, () => b.moves.open("m1"));
    await dies(a, () => a.moves.takeBack("m1"));
  }, 60_000);

  it("waits for calls under way, those among the moved objects included, and waitUntil work", async () => {
    const [a, b] = [await start(), await start()];
    const slow = a.call("alice", "slowly", 300, "late", "bob");
    await a.call("bob", "behind", 500, "behind");
    await new Promise((r) => setTimeout(r, 50));
    await move("m1", a, b, ["alice", "bob"]);
    expect(await slow).toEqual(["late"]);
    expect(await b.call("alice", "list")).toEqual(["late"]);
    expect(await b.call("bob", "list")).toEqual(["late", "behind"]);
  }, 60_000);

  it("cuts what does not end within the grace period: it writes nothing after", async () => {
    const a = await start();
    const slow = a.call("alice", "slowly", 1500, "too late");
    await new Promise((r) => setTimeout(r, 50));
    const t = Date.now();
    await a.moves.stop("m1", [notes("alice")], { graceMs: 100 });
    expect(Date.now() - t).toBeLessThan(1_000);
    expect((await slow).error).toMatch(/closed/);
    await a.moves.cancel("m1");
    expect(await a.call("alice", "list")).toEqual([]);
  }, 60_000);

  it("before the hand-over the source can go on, also after a restart, and the target forgets", async () => {
    const [a, b] = [await start(), await start()];
    await a.call("alice", "add", "one");
    await a.call("alice", "later", 700);
    const moved = await a.moves.stop("m1", [notes("alice")]);
    await b.moves.receive(moved);
    expect((await a.call("alice", "list")).error).toMatch(/is being moved/);
    expect((await b.call("alice", "list")).error).toMatch(/is being moved/);
    await a.stop();
    const again = await start(a.data);
    expect((await again.call("alice", "list")).error).toMatch(/is being moved/);
    await new Promise((r) => setTimeout(r, 700)); // its alarm comes due meanwhile
    expect((await again.moves.cancel("m1")).state).toBe("cancelled");
    await vi.waitFor(async () =>
      expect(await again.call("alice", "list")).toEqual(["one", "alarm of alice"]),
    );
    await expect(again.moves.handOver("m1")).rejects.toThrow(/cannot be handed over: it is canc/);
    expect((await b.moves.cancel("m1")).state).toBe("cancelled");
    await expect(b.moves.open("m1")).rejects.toThrow(/cannot be opened: it is cancelled/);
    expect(await b.call("alice", "list")).toEqual([]);
  }, 60_000);

  it("every step can be repeated, and restarts between them change nothing", async () => {
    let [a, b] = [await start(), await start()];
    const restart = async () => {
      await a.stop();
      await b.stop();
      [a, b] = [await start(a.data), await start(b.data)];
    };
    await a.call("alice", "add", "one");
    const moved = await a.moves.stop("m1", [notes("alice")], { from: "a", to: "b" });
    await restart();
    expect(await a.moves.stop("m1", [notes("alice")])).toEqual(moved);
    await b.moves.receive(moved);
    await b.moves.receive(moved);
    await restart();
    const handed = await a.moves.handOver("m1");
    expect(await a.moves.handOver("m1")).toEqual(handed);
    await restart();
    expect((await a.call("alice", "list")).error).toMatch(/was moved to b/);
    await b.moves.open("m1");
    expect(await b.call("alice", "add", "two")).toEqual(["one", "two"]);
    await b.moves.open("m1");
    await b.moves.receive(moved);
    await restart();
    expect(await b.call("alice", "list")).toEqual(["one", "two"]);
    expect(a.moves.get("m1")).toMatchObject({ direction: "out", state: "handed-over", peer: "b" });
    expect(b.moves.get("m1")).toMatchObject({ direction: "in", state: "opened", peer: "a" });
    expect(b.moves.get("m2")).toBeUndefined();
  }, 60_000);

  it("comes back with what was done elsewhere, and refuses an old move", async () => {
    const [a, b] = [await start(), await start()];
    await a.call("alice", "add", "one");
    await a.call("alice", "part");
    const first = await move("m1", a, b, ["alice"]);
    await b.call("alice", "add", "two");
    await b.call("alice", "part");
    await move("m2", b, a, ["alice"]);
    expect(await a.call("alice", "list")).toEqual(["one", "two"]);
    expect(await a.call("alice", "part")).toBe(3);
    // The first move again: known, and done.
    expect((await b.moves.receive(first)).state).toBe("opened");
    expect((await b.call("alice", "list")).error).toMatch(/was moved/);
    // Its data under another name does not continue what `b` had last.
    const old = structuredClone(first);
    old.moveId = "m3";
    old.objects[0].history = ["m1", "m3"];
    await expect(b.moves.receive(old)).rejects.toThrow(/does not continue what this runtime has/);
  }, 60_000);

  it("taken back, the source goes on from its copy and refuses the late return", async () => {
    const [a, b] = [await start(), await start()];
    await a.call("alice", "add", "one");
    await move("m1", a, b, ["alice"]);
    await b.call("alice", "add", "offline");
    expect((await a.moves.takeBack("m1")).state).toBe("taken-back");
    expect(await a.call("alice", "add", "server")).toEqual(["one", "server"]);
    const late = await b.moves.stop("m2", [notes("alice")]);
    await expect(a.moves.receive(late)).rejects.toThrow(/already an object of this runtime/);
    // Nor when it went on elsewhere since.
    await a.moves.stop("m4", [notes("alice")]);
    await a.moves.handOver("m4");
    await expect(a.moves.receive(late)).rejects.toThrow(/does not continue/);
    await b.moves.cancel("m2");
    expect(await b.call("alice", "list")).toEqual(["one", "offline"]);
  }, 60_000);

  it("writes over nothing the target has, takes nothing damaged, and takes all or none", async () => {
    const [a, b] = [await start(), await start()];
    await a.call("alice", "add", "one");
    await a.call("bob", "add", "a's bob");
    await b.call("bob", "add", "b's bob");
    const moved = await a.moves.stop("m1", [notes("alice"), notes("bob")]);
    await expect(b.moves.receive(moved)).rejects.toThrow(/already an object of this runtime/);
    expect(await b.call("bob", "list")).toEqual(["b's bob"]);
    const damaged: MovedObjects = structuredClone(moved);
    damaged.objects.length = 1;
    damaged.objects[0].files[0].bytes[5000] ^= 1;
    await expect(b.moves.receive(damaged)).rejects.toThrow(/arrived damaged/);
    const elsewhere = structuredClone(moved);
    elsewhere.objects.length = 1;
    elsewhere.objects[0].files[0].name = "/../../x.sqlite";
    await expect(b.moves.receive(elsewhere)).rejects.toThrow(/is not its file/);
    const renamed = structuredClone(moved);
    renamed.objects[0].uniqueKey = "other-Notes";
    await expect(b.moves.receive(renamed)).rejects.toThrow(/its namespace is "other-Notes"/);
    expect(await b.call("alice", "list")).toEqual([]);
  }, 60_000);

  it("deletes the kept copy on request; it cannot be taken back then", async () => {
    const [a, b] = [await start(), await start()];
    await a.call("alice", "add", "one");
    await a.call("alice", "part");
    await expect(a.moves.deleteCopy("m1")).rejects.toThrow(/knows no move/);
    await move("m1", a, b, ["alice"]);
    const files = () =>
      readdirSync(join(a.data, "object-moves-Notes")).filter((f) => !f.startsWith("metadata"));
    expect(files().length).toBeGreaterThan(0);
    // A deletion that failed is done by the next call.
    const index = join(
      a.data,
      "object-moves-Notes",
      files().find((f) => f.endsWith(".facets")) as string,
    );
    const whole = readFileSync(index);
    writeFileSync(index, "not a facet tree index");
    await expect(a.moves.deleteCopy("m1")).rejects.toThrow(/magic number/);
    writeFileSync(index, whole);
    await a.moves.deleteCopy("m1");
    expect(files()).toEqual([]);
    expect(a.moves.get("m1")?.state).toBe("handed-over");
    await expect(a.moves.takeBack("m1")).rejects.toThrow(/was deleted/);
    expect((await a.call("alice", "list")).error).toMatch(/was moved/);
    await move("m2", b, a, ["alice"]);
    expect(await a.call("alice", "list")).toEqual(["one"]);
  }, 60_000);

  it("the clients of an object's WebSockets see them close", async () => {
    const a = await start();
    const { port } = await a.runtime.connectWebSocket("ws://x/alice/socket");
    const closed = new Promise<unknown>((r) => {
      port.onmessage = (e: MessageEvent) => {
        if (JSON.stringify(e.data).includes("1012")) r(e.data);
      };
    });
    await a.moves.stop("m1", [notes("alice")]);
    await closed;
  }, 60_000);

  it("a host in memory refuses, and one that moved nothing keeps no record", async () => {
    const p = await loadProject(project, { format: "workerd" });
    running.add(p);
    const celld = await loadProject(project, { data: newDir(), format: "celld" });
    running.add(celld);
    await expect(celld.runtime.moves.stop("m1", [notes("alice")])).rejects.toThrow(
      /in celld's storage format/,
    );
    await expect(p.runtime.moves.stop("m1", [notes("alice")])).rejects.toThrow(
      /gives no files of single objects/,
    );
    const a = await start();
    await a.call("alice", "add", "one");
    expect(a.moves.get("m1")).toBeUndefined();
    expect(existsSync(join(a.data, "__cellb_moves.sqlite"))).toBe(false);
    await expect(a.moves.stop("m1", [{ binding: "NONE", name: "x" }])).rejects.toThrow(
      /no Durable Object binding named "NONE"/,
    );
    await expect(a.moves.stop("m1", [`Notes/${"a".repeat(64)}`])).rejects.toThrow(/not valid/);
  }, 60_000);
});
