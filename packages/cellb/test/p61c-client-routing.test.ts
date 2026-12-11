// Routing is the client's code, the same on workerd and on CellB (statewalker/cellb.dev#447):
// the fragment host adds no URL prefix and strips none. Its ingress fragment's Worker takes every
// request with its URL unchanged, as a workerd socket's service does, and reaches the other
// fragments through service bindings and their objects through getByName. The fixtures in
// test/fixtures/ingress run on the real workerd and on CellB (Node, Bun), and must answer alike.
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { createFragmentHost, type FragmentHost } from "@statewalker/cellb/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, test } from "vitest";
import { type ClientTarget, clientRoutingScenario } from "./client-routing-scenario.js";
import { startWorkerdFragments, type WorkerdFragments } from "./workerd-fragments.js";

const FIXTURES = resolve(import.meta.dirname, "fixtures/ingress");
const FRAGMENTS = {
  front: join(FIXTURES, "front"),
  kernel: join(FIXTURES, "kernel"),
  notes: join(FIXTURES, "notes"),
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const opened: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const p of opened.splice(0)) await p.close();
});

/** CellB's fragment host on Node with the fixtures, `front` its ingress. */
async function cellbHost(options: Parameters<typeof createFragmentHost>[0] = {}) {
  const host = createFragmentHost({ ingress: "front", ...options });
  opened.push(host);
  for (const [id, dir] of Object.entries(FRAGMENTS)) await host.add(id, dir);
  return host;
}

type ClientSocket = {
  accept(): void;
  send(m: string): void;
  close(): void;
  addEventListener(t: "message", f: (e: { data: unknown }) => void): void;
};

/** An accepted socket through the host, and a way to ask it one message at a time. */
async function socketOf(host: FragmentHost, path: string) {
  const res = await host.fetch(
    new Request(`http://localhost${path}`, { headers: { Upgrade: "websocket" } }),
  );
  expect(res.status).toBe(101);
  const ws = (res as Response & { webSocket: ClientSocket | null }).webSocket;
  if (!ws) throw new Error("no webSocket on the 101");
  ws.accept();
  const inbox: string[] = [];
  const waiters: ((m: string) => void)[] = [];
  ws.addEventListener("message", (e) => {
    const m = String(e.data);
    const w = waiters.shift();
    if (w) w(m);
    else inbox.push(m);
  });
  return {
    ws,
    ask(message: string) {
      ws.send(message);
      return inbox.length
        ? Promise.resolve(inbox.shift() as string)
        : new Promise<string>((r) => waiters.push(r));
    },
  };
}

const cellbTarget = (host: FragmentHost): ClientTarget => ({
  async get(path) {
    const res = await host.fetch(new Request(`http://localhost${path}`));
    return { status: res.status, body: await res.text() };
  },
  async ask(path, message) {
    const { ws, ask } = await socketOf(host, path);
    try {
      return await ask(message);
    } finally {
      ws.close();
    }
  },
});

const workerdTarget = (origin: string): ClientTarget => ({
  async get(path) {
    const res = await fetch(`${origin}${path}`);
    return { status: res.status, body: await res.text() };
  },
  ask: (path, message) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`${origin.replace(/^http/, "ws")}${path}`);
      const timer = setTimeout(() => reject(new Error("no reply in 10 s")), 10_000);
      ws.onopen = () => ws.send(message);
      ws.onmessage = (e) => {
        clearTimeout(timer);
        resolve(String(e.data));
        ws.close();
      };
      ws.onerror = () => reject(new Error("socket failed"));
    }),
});

let workerd: WorkerdFragments;
let expected: Awaited<ReturnType<typeof clientRoutingScenario>>;
beforeAll(async () => {
  workerd = await startWorkerdFragments(FRAGMENTS, "front");
  expected = await clientRoutingScenario(workerdTarget(workerd.origin));
}, 60_000);
afterAll(async () => {
  await workerd?.stop();
});

describe("the same client routing on workerd and on CellB", () => {
  test("workerd answers as the fixtures say (the reference)", () => {
    expect(expected[0]).toMatchObject({
      status: 200,
      seen: {
        class: "AppRuntime",
        name: "alice/work",
        path: "/runtimes/alice/work/notes/1",
        search: "?q=2",
        n: 1,
        id: "#1",
      },
    });
    expect(expected.find((e) => e.path === "elsewhere")).toMatchObject({ status: 404 });
  });

  test("CellB on Node: the same transcript, the URL unchanged", async () => {
    const host = await cellbHost();
    expect(await clientRoutingScenario(cellbTarget(host))).toEqual(expected);
  });

  test("CellB on Node: still routed after the object hibernated and woke", async () => {
    const host = await cellbHost({ hibernateAfterMs: 1_000 });
    const get = async (path: string) =>
      (await (await host.fetch(new Request(`http://localhost${path}`))).json()) as Record<
        string,
        unknown
      >;
    const first = await get("/runtimes/alice/work/x");
    const { ws, ask } = await socketOf(host, "/runtimes/alice/work/ws");
    const before = JSON.parse(await ask("before"));
    expect(before).toMatchObject({ name: "alice/work", id: first.id });
    await sleep(2_300); // idle ≥ 1 s at a sweep (every second): evicted
    const woke = JSON.parse(await ask("after"));
    expect(woke).toMatchObject({ name: "alice/work", message: "after", id: first.id });
    expect(woke.built).toBe(before.built + 1);
    expect(await get("/runtimes/alice/work/x")).toMatchObject({ n: 2, id: first.id });
    ws.close();
  }, 20_000);
});

describe("the ingress", () => {
  test("404 without one, or when it is not on the host; 503 while it is disabled", async () => {
    const none = createFragmentHost();
    opened.push(none);
    await none.add("kernel", FRAGMENTS.kernel);
    expect((await none.fetch(new Request("http://localhost/runtimes/a/b/x"))).status).toBe(404);

    const missing = createFragmentHost({ ingress: "front" });
    opened.push(missing);
    expect((await missing.fetch(new Request("http://localhost/x"))).status).toBe(404);

    const host = await cellbHost();
    await host.disable("front");
    expect((await host.fetch(new Request("http://localhost/runtimes/a/b/x"))).status).toBe(503);
    await host.enable("front");
    expect((await host.fetch(new Request("http://localhost/runtimes/a/b/x"))).status).toBe(200);
  });

  test("the engine routes no path itself: a fragment is reached only through the ingress", async () => {
    const host = await cellbHost();
    // What CellB used to route on its own is the ingress's path like any other.
    for (const path of ["/fragments/kernel/x", "/peers/self/runtimes/a/b/x", "/fragments/notes"])
      expect((await host.fetch(new Request(`http://localhost${path}`))).status, path).toBe(404);
  });

  test("refuses an ingress that is not a fragment id", () => {
    expect(() => createFragmentHost({ ingress: "../x" })).toThrow(/fragment id/);
  });
});

// Bun runs the sources as they are (no Bun lane in CI: skipped where `bun` is missing).
const bun = (() => {
  try {
    return execFileSync("bun", ["--version"], { encoding: "utf8" }) && "bun";
  } catch {
    return undefined;
  }
})();
describe("CellB on Bun", () => {
  it.skipIf(!bun)(
    "the same transcript as workerd",
    () => {
      const out = execFileSync(
        "bun",
        [join(import.meta.dirname, "client-routing.script.ts"), FIXTURES],
        { encoding: "utf8", timeout: 60_000 },
      );
      expect(JSON.parse(out.trim().split("\n").at(-1) ?? "null")).toEqual(expected);
    },
    90_000,
  );
});
