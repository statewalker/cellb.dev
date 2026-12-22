import { mkdtempSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";

// statewalker/cellb.dev#601: workerd warns, once per EventTarget, when an event listener returns
// a value other than a boolean (api/basics.c++ dispatchEventImpl), through `js.logWarning()`:
// to its inspector's console alone (DevTools), and as a `console warning` line under
// `workerd --verbose`, never to the Worker's logs. CellB sends it to the inspector of the Node
// realm the code runs in (node:inspector's console), the process's or a loaded Worker's thread.

/** The listeners of each route: what each returns, at which target. */
const SHARED = `
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
export async function run(path) {
  if (path === "/a") {
    const t = new EventTarget();
    t.addEventListener("x", async () => {});
    t.addEventListener("x", () => 5);
    t.dispatchEvent(new Event("x"));
    t.dispatchEvent(new Event("x"));
  }
  if (path === "/b") {
    const t2 = new EventTarget();
    t2.addEventListener("x", () => true);
    t2.addEventListener("x", () => false);
    t2.addEventListener("x", () => undefined);
    t2.addEventListener("x", () => null);
    t2.dispatchEvent(new Event("x"));
    const t3 = new EventTarget();
    t3.addEventListener("x", () => "s");
    t3.dispatchEvent(new Event("x"));
    const t4 = new EventTarget();
    t4.onx = () => 7;
    t4.dispatchEvent(new Event("x"));
    const t5 = new EventTarget();
    t5.addEventListener("x", () => 1n);
    t5.addEventListener("x", () => { throw new Error("thrown"); });
    t5.dispatchEvent(new Event("x"));
    const t6 = new EventTarget();
    t6.addEventListener("x", () => { throw new Error("thrown first"); });
    t6.addEventListener("x", () => Symbol("s"));
    t6.dispatchEvent(new Event("x"));
    const t7 = new EventTarget();
    t7.addEventListener("x", { handleEvent: () => () => 0 });
    t7.dispatchEvent(new Event("x"));
  }
  if (path === "/c") {
    addEventListener("y", () => ({}));
    dispatchEvent(new Event("y"));
    dispatchEvent(new Event("y"));
    const c = new AbortController();
    c.signal.addEventListener("abort", () => 1);
    c.abort();
    const ch = new MessageChannel();
    ch.port1.addEventListener("message", () => 2);
    ch.port1.start();
    ch.port2.postMessage("m");
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    client.accept();
    server.onmessage = () => "ws";
    client.send("hi");
    await settle(20);
  }
  if (path === "/d") {
    const c = new AbortController();
    c.signal.onabort = () => 1;
    c.abort();
    const ch = new MessageChannel();
    ch.port1.onmessage = () => 2;
    ch.port2.postMessage("m");
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    client.accept();
    client.addEventListener("message", () => [1]);
    server.send("to client");
    const t = new EventTarget();
    t.addEventListener("x", () => true);
    t.addEventListener("x", () => new Boolean(false));
    t.dispatchEvent(new Event("x"));
    await settle(20);
  }
  return "ok " + path;
}`;

const WORKER = `
import { run } from "./shared.js";
const SHARED = ${JSON.stringify(SHARED)};
addEventListener("error", (e) => e.preventDefault());
export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    // /loaded/<name>/<route>: the route in a loaded Worker of that name.
    if (path.startsWith("/loaded/")) {
      const [, , name, route] = path.split("/");
      const worker = env.LOADER.get(name, () => ({
        compatibilityDate: "2026-12-17",
        mainModule: "main.js",
        modules: {
          "main.js": 'import { run } from "./shared.js"; addEventListener("error", (e) => e.preventDefault()); export default { async fetch(req) { return new Response(await run("/" + new URL(req.url).pathname.split("/")[3])); } };',
          "shared.js": SHARED,
        },
      }));
      return worker.getEntrypoint().fetch(req);
    }
    return new Response(await run(path));
  },
};`;

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "listener-return-"));
  writeFileSync(
    join(dir, "wrangler.jsonc"),
    JSON.stringify({
      name: "returns",
      main: "index.js",
      compatibility_date: "2026-12-17",
      worker_loaders: [{ binding: "LOADER" }],
    }),
  );
  writeFileSync(join(dir, "index.js"), WORKER);
  writeFileSync(join(dir, "shared.js"), SHARED);
  return dir;
}

const PROMISE =
  "An event handler returned a promise that will be ignored. Event handlers should not have a return value and should not be async functions.";
/** A warning by what it names: "promise", or the value's type (the rest of workerd's text). */
const short = (m: string) =>
  m === PROMISE
    ? "promise"
    : (/^An event handler returned a value of type "(\w+)" that will be ignored\. Event handlers should not have a return value\.$/.exec(
        m,
      )?.[1] ?? m);

/**
 * What workerd 1.20261217.1 said for each request, in order (`workerd serve --verbose` for the
 * Worker, Miniflare's `verbose` for loaded Workers, alike): the `console warning` lines. The
 * asynchronous ones (a port's message, a socket's) are compared without their order.
 */
const WORKERD: [string, string[]][] = [
  ["/a", ["promise"]],
  ["/b", ["object", "string", "number", "bigint", "symbol", "function"]],
  ["/c", ["object", "number", "number", "string"]],
  ["/d", ["number", "object", "number", "object"]],
  ["/a", ["promise"]],
  ["/c", ["number", "number", "string"]],
  ["/d", ["number", "object", "number", "object"]],
];

/** The warnings the inspector gets: the process's console, and every thread's. */
function inspectorWarnings(): { warnings: string[]; close(): void } {
  const warnings: string[] = [];
  const session = new Session();
  session.connect();
  const take = (params: { type: string; args: { value?: unknown }[] }) => {
    const text = params.args[0]?.value;
    if (
      params.type === "warning" &&
      typeof text === "string" &&
      text.startsWith("An event handler")
    )
      warnings.push(text);
  };
  session.on("Runtime.consoleAPICalled", ({ params }) => take(params));
  session.on("NodeWorker.attachedToWorker", ({ params }) =>
    session.post("NodeWorker.sendMessageToWorker", {
      sessionId: params.sessionId,
      message: JSON.stringify({ id: 1, method: "Runtime.enable" }),
    }),
  );
  session.on("NodeWorker.receivedMessageFromWorker", ({ params }) => {
    const m = JSON.parse(params.message) as { method?: string; params?: unknown };
    if (m.method === "Runtime.consoleAPICalled") take(m.params as Parameters<typeof take>[0]);
  });
  session.post("Runtime.enable");
  session.post("NodeWorker.enable", { waitForDebuggerOnStart: false });
  return { warnings, close: () => session.disconnect() };
}

/** Each request's warnings, as workerd's are compared. */
async function warningsOf(
  fetch: (path: string) => Promise<Response>,
  warnings: string[],
  prefix: string,
): Promise<[string, string[]][]> {
  const seen: [string, string[]][] = [];
  for (const [path] of WORKERD) {
    const from = warnings.length;
    const res = await fetch(`${prefix}${path}`);
    expect(await res.text()).toBe(`ok ${path}`);
    // A thread's inspector messages come a moment later.
    await new Promise((r) => setTimeout(r, 100));
    seen.push([path, warnings.slice(from).map(short)]);
  }
  return seen;
}

const sorted = (log: [string, string[]][]) =>
  log.map(([path, w]): [string, string[]] => [path, [...w].sort()]);

afterEach(() => vi.restoreAllMocks());

describe("P601 a listener's return value: workerd's warning, in the inspector", () => {
  it.each([
    ["the Worker", "", {}],
    ["a loaded Worker, in its thread", "/loaded/one", {}],
    ["a loaded Worker, in the project's realm", "/loaded/one", { isolatedModules: undefined }],
  ])(
    "%s",
    async (_, prefix, where) => {
      const written: string[] = [];
      for (const stream of [process.stdout, process.stderr])
        vi.spyOn(stream, "write").mockImplementation((chunk: unknown) => {
          written.push(String(chunk));
          return true;
        });
      const inspector = inspectorWarnings();
      const { runtime } = await loadNodeProject(project(), {
        openSql: nodeSqliteOpener(),
        files: new MemFilesApi(),
        ...where,
      });
      try {
        const log = await warningsOf(
          (path) => runtime.fetch(new Request(`http://t${path}`)),
          inspector.warnings,
          prefix,
        );
        expect(sorted(log)).toEqual(sorted(WORKERD));
        // A second loaded Worker is a global of its own.
        if (prefix) {
          const from = inspector.warnings.length;
          await runtime.fetch(new Request("http://t/loaded/two/c"));
          await new Promise((r) => setTimeout(r, 100));
          expect(inspector.warnings.slice(from).map(short).sort()).toEqual(
            ["object", "number", "number", "string"].sort(),
          );
        }
        // Only the inspector hears it: neither the host's output nor the Worker's logs.
        expect(written.filter((s) => s.includes("An event handler"))).toEqual([]);
      } finally {
        inspector.close();
        await runtime.close();
      }
    },
    60_000,
  );
});
