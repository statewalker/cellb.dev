import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadProject } from "../src/node.js";

// An RpcTarget a stateless request sends to a Durable Object is called back in that request, as
// on workerd (statewalker/cellb.dev#597): with bind_asynclocalstorage_snapshot_to_request a
// function the sender bound runs in its methods, one another request bound throws, and what a
// method binds belongs to the sender. Answers recorded from `workerd serve` 1.20261217.1.

const WORKER = `
import { AsyncLocalStorage } from "node:async_hooks";
import { DurableObject, RpcTarget } from "cloudflare:workers";
let savedB;
const t = (f) => {
  try {
    return "ran " + f(() => "inner");
  } catch (e) {
    return "threw " + e.message;
  }
};
class Target extends RpcTarget {
  constructor(savedA) {
    super();
    this.savedA = savedA;
  }
  m() {
    return { own: t(this.savedA), other: t(savedB), fresh: typeof AsyncLocalStorage.snapshot() };
  }
  later() {
    this.fromCall = AsyncLocalStorage.snapshot();
    return "kept";
  }
  runLater() {
    return t(this.fromCall);
  }
}
export class Obj extends DurableObject {
  async take(target) {
    return target.m();
  }
  async keep(target) {
    await target.later();
    return target.runLater();
  }
}
export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (path === "/make") {
      savedB = AsyncLocalStorage.snapshot();
      return new Response("made");
    }
    const stub = env.O.get(env.O.idFromName("x"));
    if (path === "/send") return Response.json(await stub.take(new Target(AsyncLocalStorage.snapshot())));
    if (path === "/keep") {
      const target = new Target(AsyncLocalStorage.snapshot());
      const r = await stub.keep(target);
      return Response.json({ inDo: r, here: t(target.fromCall) });
    }
    return new Response("not found", { status: 404 });
  },
};
`;

const THREW =
  "threw Cannot call this AsyncLocalStorage bound function outside of the request in which it was created.";

let dir: string;
let project: Awaited<ReturnType<typeof loadProject>>;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "p597t-"));
  writeFileSync(join(dir, "index.js"), WORKER);
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "p597t",
      main: "index.js",
      compatibility_date: "2026-12-17",
      durable_objects: { bindings: [{ name: "O", class_name: "Obj" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Obj"] }],
    }),
  );
  project = await loadProject(dir);
});
afterAll(async () => {
  await project?.close();
  rmSync(dir, { recursive: true, force: true });
});

it("an RpcTarget a stateless request sent is called in that request (#597)", async () => {
  const get = async (path: string) => (await project.fetch(new Request(`http://w${path}`))).json();
  expect(await (await project.fetch(new Request("http://w/make"))).text()).toBe("made");
  expect(await get("/send")).toEqual({ own: "ran inner", other: THREW, fresh: "function" });
  expect(await get("/keep")).toEqual({ inDo: "ran inner", here: "ran inner" });
});
