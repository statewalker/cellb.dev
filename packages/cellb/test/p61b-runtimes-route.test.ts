// The fragment host's app-runtime route (statewalker/cellb.dev#443; statewalker-root ADR
// 2026-12-11-app-runtimes-and-fragment-instances, point 7): `/runtimes/<user>/<name>/…` goes
// straight to `idFromName("<user>/<name>")` of the configured app-runtime class, with no router
// DO in between. Nothing under `/runtimes/` reaches any other class.
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { createFragmentHost, type FragmentHost } from "@statewalker/cellb/node";
import { afterEach, describe, expect, it, test } from "vitest";

const PKG = resolve(import.meta.dirname, "..");
const KERNEL = join(PKG, "test/fixtures/fragments/kernel");
const ALPHA = join(PKG, "test/fixtures/fragments/alpha");
const KERNEL_ID = "org.example.kernel";
const APP_RUNTIME = { fragment: KERNEL_ID, binding: "APP_RUNTIME" } as const;

const req = (path: string, init?: RequestInit) => new Request(`http://localhost${path}`, init);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const opened: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const p of opened.splice(0)) await p.close();
});

async function kernelHost(options: Parameters<typeof createFragmentHost>[0] = {}) {
  const host = createFragmentHost({ appRuntime: APP_RUNTIME, ...options });
  opened.push(host);
  await host.add(KERNEL_ID, KERNEL, { entry: "FRAGMENT" });
  return host;
}

async function json(host: FragmentHost, path: string) {
  const res = await host.fetch(req(path));
  const body = await res.text();
  expect(res.status, body).toBe(200);
  return JSON.parse(body) as Record<string, unknown>;
}

function idOf(host: FragmentHost, name: string): string {
  const env = host.project(KERNEL_ID)?.runtime.env;
  if (!env) throw new Error(`${KERNEL_ID} is not running`);
  const ns = env.APP_RUNTIME as { idFromName(name: string): { toString(): string } };
  return ns.idFromName(name).toString();
}

type ClientSocket = {
  accept(): void;
  send(m: string): void;
  close(): void;
  addEventListener(t: "message", f: (e: { data: unknown }) => void): void;
};

/** Opens a WebSocket to `path` through the host; resolves the accepted client end. */
async function connect(host: FragmentHost, path: string) {
  const res = await host.fetch(req(path, { headers: { Upgrade: "websocket" } }));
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
    async ask(message: string) {
      ws.send(message);
      const m = inbox.shift() ?? (await new Promise<string>((r) => waiters.push(r)));
      return JSON.parse(m) as Record<string, unknown>;
    },
  };
}

describe("/runtimes/<user>/<name>/…: straight to the app runtime", () => {
  test("an HTTP request reaches idFromName(<user>/<name>) of the app-runtime class, prefix stripped", async () => {
    const host = await kernelHost();
    const seen = await json(host, "/runtimes/alice/work/notes/1?q=2");
    expect(seen).toMatchObject({
      class: "AppRuntime",
      name: "alice/work",
      path: "/notes/1",
      search: "?q=2",
      n: 1,
    });
    expect(seen.id).toBe(idOf(host, "alice/work"));
    // The bare name reaches the app runtime at "/", with or without its trailing slash.
    expect(await json(host, "/runtimes/alice/work")).toMatchObject({ path: "/", n: 2 });
    expect(await json(host, "/runtimes/alice/work/")).toMatchObject({ path: "/", n: 3 });
    // Escaped segments are decoded into the name.
    expect(await json(host, "/runtimes/alice/my%20work/x")).toMatchObject({
      name: "alice/my work",
      n: 1,
    });
  });

  test("a WebSocket upgrade reaches the same instance", async () => {
    const host = await kernelHost();
    const { ws, ask } = await connect(host, "/runtimes/alice/work/ws");
    const reply = await ask("hello");
    expect(reply).toMatchObject({ class: "AppRuntime", name: "alice/work", message: "hello" });
    expect(reply.id).toBe(idOf(host, "alice/work"));
    ws.close();
  });

  test("two names stay apart: each its own instance and storage", async () => {
    const host = await kernelHost();
    expect(await json(host, "/runtimes/alice/work/x")).toMatchObject({ n: 1 });
    expect(await json(host, "/runtimes/alice/work/x")).toMatchObject({ n: 2 });
    const bob = await json(host, "/runtimes/bob/work/x");
    expect(bob).toMatchObject({ name: "bob/work", n: 1 });
    expect(bob.id).toBe(idOf(host, "bob/work"));
    expect(await json(host, "/runtimes/alice/home/x")).toMatchObject({ name: "alice/home", n: 1 });
    // Sockets too.
    const a = await connect(host, "/runtimes/alice/work/ws");
    const b = await connect(host, "/runtimes/bob/work/ws");
    expect(await a.ask("1")).toMatchObject({ name: "alice/work" });
    expect(await b.ask("2")).toMatchObject({ name: "bob/work" });
    a.ws.close();
    b.ws.close();
  });

  test("still routes after the instance hibernated and woke: HTTP and its hibernatable socket", async () => {
    const host = await kernelHost({ hibernateAfterMs: 1_000 });
    const first = await json(host, "/runtimes/alice/work/x");
    expect(first).toMatchObject({ n: 1 });
    const { ws, ask } = await connect(host, "/runtimes/alice/work/ws");
    const before = (await ask("before")).built as number;
    await sleep(2_300); // idle ≥ 1 s at a sweep (every second): evicted
    // The socket's next message wakes it: built again, the same instance.
    const woke = await ask("after");
    expect(woke).toMatchObject({ name: "alice/work", message: "after", id: first.id });
    expect(woke.built).toBe(before + 1);
    // And HTTP finds it with its storage.
    expect(await json(host, "/runtimes/alice/work/x")).toMatchObject({ n: 2, id: first.id });
    ws.close();
  }, 20_000);
});

describe("nothing under /runtimes/ reaches another class", () => {
  test("a path that names a fragment or its instance still lands in the app runtime", async () => {
    const host = await kernelHost();
    await host.add("org.example.alpha", ALPHA);
    // `<app runtime>/<fragment id>` is a fragment instance's name: here it is a path inside the
    // app runtime `alice/work`.
    expect(await json(host, "/runtimes/alice/work/org.example.alpha/x")).toMatchObject({
      class: "AppRuntime",
      name: "alice/work",
      path: "/org.example.alpha/x",
    });
    // Dot segments are resolved by the URL before routing, and escaped ones are refused.
    // (`/runtimes/alice/work/../../fragments/<id>/x` is `/runtimes/fragments/<id>/x`: an app
    // runtime named `fragments/<id>`, never the fragment.)
    expect(
      await json(host, "/runtimes/alice/work/../../fragments/org.example.alpha/x"),
    ).toMatchObject({ class: "AppRuntime", name: "fragments/org.example.alpha", path: "/x" });
    // An escaped dot segment is a dot segment to the URL: `/runtimes/alice/%2e/x` is
    // `/runtimes/alice/x`, and `/runtimes/%2E%2E/work/x` is `/work/x`.
    expect(await json(host, "/runtimes/alice/%2e/x")).toMatchObject({
      class: "AppRuntime",
      name: "alice/x",
      path: "/",
    });
    for (const path of [
      "/runtimes/%2E%2E/work/x",
      "/runtimes/alice%2Fwork/x/y",
      "/runtimes/alice/work%2Fextra/x",
      "/runtimes//work/x",
      "/runtimes/alice//x",
      "/runtimes/alice",
      "/runtimes/alice/",
      "/runtimes/",
      "/runtimes",
      "/runtimes/%E0/work/x",
    ])
      expect((await host.fetch(req(path))).status, path).toBe(404);
  });

  test("the configured fragment's other classes are never reached: its entry stays at /fragments/", async () => {
    const host = await kernelHost();
    expect(await json(host, `/fragments/${KERNEL_ID}/x`)).toMatchObject({ class: "Fragment" });
    expect(await json(host, "/runtimes/alice/work/x")).toMatchObject({ class: "AppRuntime" });
  });

  test("404 without a configured app runtime, or when its fragment is not on the host", async () => {
    const plain = createFragmentHost();
    opened.push(plain);
    await plain.add(KERNEL_ID, KERNEL, { entry: "FRAGMENT" });
    expect((await plain.fetch(req("/runtimes/alice/work/x"))).status).toBe(404);

    const empty = createFragmentHost({ appRuntime: APP_RUNTIME });
    opened.push(empty);
    expect((await empty.fetch(req("/runtimes/alice/work/x"))).status).toBe(404);
  });

  test("404 when the configured binding is not one of the project's Durable Object bindings", async () => {
    const host = await kernelHost({ appRuntime: { fragment: KERNEL_ID, binding: "LABEL" } });
    expect((await host.fetch(req("/runtimes/alice/work/x"))).status).toBe(404);
    const other = await kernelHost({ appRuntime: { fragment: KERNEL_ID, binding: "NOPE" } });
    expect((await other.fetch(req("/runtimes/alice/work/x"))).status).toBe(404);
  });

  test("refuses an app-runtime fragment that is not a fragment id", () => {
    expect(() => createFragmentHost({ appRuntime: { fragment: "../x", binding: "A" } })).toThrow(
      /fragment id/,
    );
  });

  test("503 while the app runtime's fragment is disabled; routes again once enabled", async () => {
    const host = await kernelHost();
    expect(await json(host, "/runtimes/alice/work/x")).toMatchObject({ n: 1 });
    await host.disable(KERNEL_ID);
    expect((await host.fetch(req("/runtimes/alice/work/x"))).status).toBe(503);
    await host.enable(KERNEL_ID);
    expect(await json(host, "/runtimes/alice/work/x")).toMatchObject({ n: 1 });
  });

  test("/peers/{self}/runtimes/… answers as /runtimes/…", async () => {
    const host = await kernelHost({ peerId: "self" });
    expect(await json(host, "/peers/self/runtimes/alice/work/x")).toMatchObject({
      name: "alice/work",
      path: "/x",
    });
    expect((await host.fetch(req("/peers/other/runtimes/alice/work/x"))).status).toBe(404);
    // Over an authenticated link too.
    const res = await host.serveLink(req("/peers/self/runtimes/alice/work/x"));
    expect(res.status).toBe(200);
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
describe("on Bun", () => {
  it.skipIf(!bun)(
    "HTTP, a socket, two names and a wake after hibernation, as on Node",
    () => {
      const out = execFileSync(
        "bun",
        [join(import.meta.dirname, "runtimes-route.script.ts"), KERNEL],
        { encoding: "utf8", timeout: 60_000 },
      );
      const r = JSON.parse(out.trim().split("\n").at(-1) ?? "{}");
      expect(r.http).toMatchObject({ class: "AppRuntime", name: "alice/work", path: "/x", n: 1 });
      expect(r.http.id).toBe(r.ids.alice);
      expect(r.bob).toMatchObject({ name: "bob/work", n: 1 });
      expect(r.bob.id).toBe(r.ids.bob);
      expect(r.socket).toMatchObject({ name: "alice/work", message: "hi" });
      expect(r.woke).toMatchObject({ name: "alice/work", message: "again" });
      expect(r.woke.built).toBe(r.socket.built + 1);
      expect(r.after).toMatchObject({ name: "alice/work", n: 2 });
      expect(r.other).toBe(404);
    },
    90_000,
  );
});
