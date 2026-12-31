import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Page, test } from "@playwright/test";
import { idFromName } from "../src/core/id.ts";
import type { MovedObjects } from "../src/core/object-moves.ts";
import { buildProject } from "../src/project/build.ts";
import { loadProject } from "../src/project/node-load.ts";

// statewalker/statewalker-root#1219: chosen objects move between a running browser host (one
// worker over an OPFS pool) and a running Node host, both ways, with an alarm and a Workflow
// under way. Node to Node is test/p1217-object-moves.test.ts.
const PKG = resolve(import.meta.dirname, "..");
const PROJECT = join(PKG, "test/fixtures/object-moves");
const PUBLIC = join(PKG, "e2e-browser/pages/public/built");

/** Builds `project` where the pages load it from, once Vite serves it. */
async function built(page: Page, project: string) {
  const name = `moves-${Date.now().toString(36)}`;
  const out = join(PUBLIC, name);
  await buildProject(project, out);
  for (const f of readdirSync(out, { recursive: true, encoding: "utf8" })) {
    if (statSync(join(out, f)).isDirectory()) continue;
    await expect
      .poll(
        async () =>
          (await (await page.request.get(`/built/${name}/${relative(out, join(out, f))}`)).body())
            .length,
        { timeout: 15_000 },
      )
      .toBe(statSync(join(out, f)).size);
  }
  return { url: `/built/${name}/`, remove: () => rmSync(out, { recursive: true, force: true }) };
}

/** A tab's host: what `runtime.moves` offers there, and calls to the project. */
async function tab(page: Page, url: string, data: string, first: object = {}) {
  const start = async (options = {}) => {
    await page.goto("/object-moves/");
    await page.waitForFunction(() => document.body.dataset.ready === "true");
    await run("load", url, data, options);
  };
  // biome-ignore lint/suspicious/noExplicitAny: answers of the page's worker
  const run = (op: string, ...args: unknown[]): Promise<any> =>
    // biome-ignore lint/suspicious/noExplicitAny: set by the page
    page.evaluate(([o, a]) => (window as any).__host(o, ...(a as unknown[])), [op, args] as const);
  await start(first);
  return {
    data,
    run,
    call: (name: string, method: string, ...args: unknown[]) =>
      run("call", `/${name}/${method}`, args),
    stop: async (id: string, objects: unknown[], options = {}): Promise<MovedObjects> => {
      const m = await run("stop", id, objects, options);
      for (const o of m.objects)
        for (const f of o.files) f.bytes = new Uint8Array(Buffer.from(f.bytes, "base64"));
      return m;
    },
    receive: (m: MovedObjects) =>
      run("receive", {
        ...m,
        objects: m.objects.map((o) => ({
          ...o,
          files: o.files.map((f) => ({ ...f, bytes: Buffer.from(f.bytes).toString("base64") })),
        })),
      }),
    /** The tab goes without closing its host, and comes back on the same data. */
    crash: async (options = {}) => {
      await page.goto("about:blank");
      await start(options);
    },
  };
}

async function node() {
  const dir = mkdtempSync(join(tmpdir(), "cellb-moves-"));
  const p = await loadProject(PROJECT, { data: dir, format: "workerd", closeGraceMs: 100 });
  return {
    moves: p.runtime.moves,
    call: async (name: string, method: string, ...args: unknown[]) =>
      (
        await p.fetch(
          new Request(`http://x/${name}/${method}`, { method: "POST", body: JSON.stringify(args) }),
        )
      ).json(),
    close: async () => {
      await p.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const alice = { binding: "NOTES", name: "alice" };
const job = { workflow: "export", instance: "job" };

test("chosen objects move tab → Node → tab, a Workflow and an alarm under way", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const project = await built(page, PROJECT);
  const server = await node();
  try {
    const browser = await tab(page, project.url, `moves-a-${Date.now().toString(36)}`);
    await browser.call("alice", "add", "from the tab");
    expect(await browser.call("alice", "part")).toBe(1);
    await browser.call("bob", "add", "bob's");
    await server.call("carol", "add", "carol's");
    await browser.call("workflow", "start", "job", { log: "alice", pause: 4000 });
    await expect
      .poll(async () => (await browser.call("workflow", "status", "job")).status)
      .toBe("waiting");

    await server.moves.receive(await browser.stop("out", [alice, job], { to: "server" }));
    await browser.run("handOver", "out");
    await server.moves.open("out");
    // Both go on with the rest.
    expect(await browser.call("bob", "list")).toEqual(["bob's"]);
    expect(await server.call("carol", "list")).toEqual(["carol's"]);
    // The tab is gone, and the job goes on.
    await page.goto("about:blank");
    await expect
      .poll(() => server.call("alice", "list"), { timeout: 15_000 })
      .toEqual(["from the tab", "first", "second"]);
    await expect
      .poll(async () => (await server.call("workflow", "status", "job")).status)
      .toBe("complete");
    expect(await server.call("alice", "part")).toBe(2);
    await server.call("alice", "later", 3000);

    // Back into a tab that has the older copy, with an alarm to come.
    const again = await tab(page, project.url, browser.data);
    expect((await again.call("alice", "list")).error).toMatch(/was moved to server/);
    await again.receive(await server.moves.stop("in", [alice, job], { to: "tab" }));
    await server.moves.handOver("in");
    await again.run("open", "in");
    await expect
      .poll(() => again.call("alice", "list"), { timeout: 15_000 })
      .toEqual(["from the tab", "first", "second", "alarm of alice"]);
    expect(await again.call("alice", "part")).toBe(3);
    expect((await again.call("workflow", "status", "job")).status).toBe("complete");
    expect(await again.call("bob", "list")).toEqual(["bob's"]);
  } finally {
    await server.close();
    project.remove();
  }
});

test("a tab that goes in the middle of a move leaves the objects active in one place", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const project = await built(page, PROJECT);
  const server = await node();
  try {
    const browser = await tab(page, project.url, `moves-b-${Date.now().toString(36)}`);
    await browser.call("alice", "add", "one");
    const moved = await browser.stop("m1", [alice], { to: "server" });
    await server.moves.receive(moved);
    await browser.crash();
    // Not handed over: nobody's yet, and the tab answers the same data, or goes on alone.
    expect((await browser.call("alice", "list")).error).toMatch(/is being moved/);
    expect(await browser.stop("m1", [alice])).toEqual(moved);
    await browser.run("cancel", "m1");
    await server.moves.cancel("m1");
    expect(await browser.call("alice", "add", "two")).toEqual(["one", "two"]);
    // Handed over: the server's, whatever the tab does.
    await server.moves.receive(await browser.stop("m2", [alice], { to: "server" }));
    await browser.run("handOver", "m2");
    await browser.crash();
    expect((await browser.call("alice", "list")).error).toMatch(/was moved to server/);
    expect((await browser.run("get", "m2")).state).toBe("handed-over");
    await server.moves.open("m2");
    expect(await server.call("alice", "list")).toEqual(["one", "two"]);
    // Received by the tab and not opened before it goes: opened when it is back.
    await browser.receive(await server.moves.stop("m3", [alice]));
    await server.moves.handOver("m3");
    await browser.crash();
    await browser.run("open", "m3");
    expect(await browser.call("alice", "list")).toEqual(["one", "two"]);
  } finally {
    await server.close();
    project.remove();
  }
});

test("an object with a facet in a Dedicated Worker of its own is refused, and goes on", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const project = await built(page, join(PKG, "conformance/projects/isolation-api"));
  try {
    const browser = await tab(page, project.url, `moves-c-${Date.now().toString(36)}`);
    const probe = async () => {
      const { a, b } = await browser.run("call", "/facet", []);
      return [a.n, b.n];
    };
    expect(await probe()).toEqual([1, 2]);
    const holder = { binding: "HOLDER", name: "h" };
    await expect(browser.stop("m1", [holder])).rejects.toThrow(/keeps its data in the Dedicated/);
    expect(await probe()).toEqual([3, 4]);
    // Also when the facet has not run since the tab opened.
    await browser.crash();
    await expect(browser.stop("m2", [holder])).rejects.toThrow(/keeps its data in the Dedicated/);
    // An object without facets may move, but not while a pool of loaded code has no known owner.
    const other = { binding: "HOLDER", name: "other" };
    await browser.run("stop", "m3", [other]);
    await browser.run("cancel", "m3");
    const facetPool = (await browser.run("pools")).find((n: string) => n.includes("-ISO-facet."));
    for (const [orphan, remedy] of [
      [
        facetPool.replace(/facet\..*/, `facet.${"0".repeat(64)}`),
        /may be Holder.*loaded code once, or/,
      ],
      [facetPool.replace(/ISO-facet\..*/, "iso-v1"), /may be Holder.*then remove the pool/],
    ] as const) {
      await browser.run("orphan", orphan);
      await expect(browser.stop("m4", [other])).rejects.toThrow(remedy);
      await page.evaluate(
        async (n) => (await navigator.storage.getDirectory()).removeEntry(n),
        orphan,
      );
    }
    await browser.run("stop", "m4", [other]);
  } finally {
    project.remove();
  }
});

test("a facet that ran in the host's realm before it was isolated is refused too", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const project = await built(page, join(PKG, "conformance/projects/isolation-api"));
  try {
    const browser = await tab(page, project.url, `moves-d-${Date.now().toString(36)}`);
    await browser.crash({ isolateScript: false });
    await browser.run("call", "/facet", []);
    await browser.crash();
    await browser.run("call", "/facet", []);
    await expect(browser.stop("m1", [{ binding: "HOLDER", name: "h" }])).rejects.toThrow(
      /keeps its data in the Dedicated/,
    );
    // Also in a tab that does not isolate loaded code any more.
    await browser.crash({ isolateScript: false });
    await expect(browser.stop("m2", [{ binding: "HOLDER", name: "h" }])).rejects.toThrow(
      /keeps its data in the Dedicated/,
    );
  } finally {
    project.remove();
  }
});

// statewalker/statewalker-root#1220; on Node: test/p1220-workflow-namespace.test.ts.
test("a Workflow's instance kept under CellB 0.34's key moves in, and goes on", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const project = await built(page, PROJECT);
  const dir = mkdtempSync(join(tmpdir(), "cellb-former-"));
  try {
    const p = await loadProject(PROJECT, { data: dir, format: "workerd", closeGraceMs: 100 });
    const post = (path: string, ...args: unknown[]) =>
      p.fetch(new Request(`http://x${path}`, { method: "POST", body: JSON.stringify(args) }));
    await post("/workflow/start", "job", { log: "alice", pause: 3000 });
    await expect
      .poll(async () => (await (await post("/workflow/status", "job")).json()).status)
      .toBe("waiting");
    await p.close();
    const key = "miniflare-workflows-export";
    const [now, old] = [key, `object-moves-${key}`].map((k) => idFromName(k, "job").toString());
    const index = new DatabaseSync(join(dir, "workflows", key, "metadata.sqlite"));
    index.prepare("UPDATE _cf_ALARM SET actor_id = ?").run(old);
    index.close();
    const cells = readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((f) => /\.(sqlite|facets)$/.test(f) && !f.startsWith("__"))
      .map((f) => [
        f.replace(`workflows/${key}`, `object-moves-${key}`).replace(now, old),
        readFileSync(join(dir, f)).toString("base64"),
      ]);
    const browser = await tab(page, project.url, `moves-e-${Date.now().toString(36)}`, { cells });
    await expect
      .poll(() => browser.call("alice", "list"), { timeout: 15_000 })
      .toEqual(["first", "second"]);
    expect((await browser.call("workflow", "status", "job")).status).toBe("complete");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    project.remove();
  }
});
