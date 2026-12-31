import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { idFromName } from "../src/core/id.js";
import type { LoadedProject } from "../src/node.js";
import { loadProject } from "../src/node.js";

// A Workflow's instances have the directory and the ids `workerd serve` gives them
// (statewalker/statewalker-root#1220). CellB 0.34 and earlier put the Worker's name before the key.
const PROJECT = join(__dirname, "fixtures/object-moves");
const KEY = "miniflare-workflows-export";
const FORMER = `object-moves-${KEY}`;
const now = (id: string) => `${idFromName(KEY, id)}.sqlite`;

let running: LoadedProject | undefined;
const stop = async () => {
  await running?.close();
  running = undefined;
};
afterEach(stop);
async function start(data: string) {
  const p = await loadProject(PROJECT, { data, format: "workerd", closeGraceMs: 100 });
  running = p;
  return async (name: string, method: string, ...args: unknown[]) =>
    (
      await p.fetch(
        new Request(`http://x/${name}/${method}`, { method: "POST", body: JSON.stringify(args) }),
      )
    ).json();
}
const files = (dir: string) =>
  existsSync(dir) ? readdirSync(dir).filter((f) => /^\w{64}\.sqlite$/.test(f)) : [];

/** A data directory as CellB 0.34 left it: one instance done, one waiting. */
async function former() {
  const data = mkdtempSync(join(tmpdir(), "p1220-"));
  const call = await start(data);
  await call("workflow", "start", "done", { log: "alice", pause: 10 });
  await vi.waitFor(async () =>
    expect((await call("workflow", "status", "done")).status).toBe("complete"),
  );
  await call("workflow", "start", "job", { log: "bob", pause: 1500 });
  await vi.waitFor(async () =>
    expect((await call("workflow", "status", "job")).status).toBe("waiting"),
  );
  await stop();
  renameSync(join(data, "workflows", KEY), join(data, FORMER));
  rmSync(join(data, "workflows"), { recursive: true });
  const index = new DatabaseSync(join(data, FORMER, "metadata.sqlite"));
  for (const id of ["done", "job"]) {
    const old = idFromName(FORMER, id).toString();
    renameSync(join(data, FORMER, now(id)), join(data, FORMER, `${old}.sqlite`));
    index
      .prepare("UPDATE _cf_ALARM SET actor_id = ? WHERE actor_id = ?")
      .run(old, idFromName(KEY, id).toString());
  }
  // An instance without an alarm is known by its history only.
  index
    .prepare("DELETE FROM _cf_ALARM WHERE actor_id = ?")
    .run(idFromName(FORMER, "done").toString());
  index.close();
  return data;
}

describe("P1220 a Workflow's instances where workerd serve keeps them", () => {
  it("instances stored under the earlier key move in, and the one under way goes on", async () => {
    const data = await former();
    const call = await start(data);
    expect(files(join(data, "workflows", KEY)).sort()).toEqual([now("done"), now("job")].sort());
    expect(existsSync(join(data, FORMER))).toBe(false);
    // Its alarm wakes it: no call is needed.
    await vi.waitFor(async () => expect(await call("bob", "list")).toEqual(["first", "second"]), {
      timeout: 5_000,
    });
    expect((await call("workflow", "status", "done")).status).toBe("complete");
    expect((await call("workflow", "status", "job")).status).toBe("complete");
  }, 60_000);

  it("goes on after a stop in the middle, and leaves one whose new place is taken", async () => {
    const data = await former();
    const to = join(data, "workflows", KEY);
    mkdirSync(to, { recursive: true });
    // Copied and not removed yet: the same bytes.
    cpSync(join(data, FORMER, `${idFromName(FORMER, "job")}.sqlite`), join(to, now("job")));
    // Another instance of that name.
    new DatabaseSync(join(to, now("done"))).exec("CREATE TABLE other (x)");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const call = await start(data);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/"done" exists under its new id/));
    warn.mockRestore();
    expect(files(join(data, FORMER))).toEqual([`${idFromName(FORMER, "done")}.sqlite`]);
    await vi.waitFor(async () => expect(await call("bob", "list")).toEqual(["first", "second"]), {
      timeout: 5_000,
    });
  }, 60_000);
});
