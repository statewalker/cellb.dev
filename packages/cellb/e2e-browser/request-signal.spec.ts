import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { bundleWorkerForBrowser } from "../src/node.ts";

// A page that gives up on its request to a project its tab serves through the ServiceWorker
// (installProjectRouter, a shard worker's cellsHttpHandler): the Worker's `request.signal` aborts
// as workerd's does when the client goes away, with `AbortError: The client has disconnected`
// (enable_request_signal, on from 2026-11-17), and never so with `disable_request_signal`
// (statewalker/cellb.dev#550). It does once the Worker's answer has started: Chromium tells a
// ServiceWorker nothing of a request the page gives up on before that (its FetchEvent's
// `request.signal` never aborts), a gap (docs/gaps.md) the last test pins. workerd's own
// behaviour, over sockets: test/p274-request-signal.test.ts.

/**
 * `/hold` keeps the client waiting until its signal aborts, or 5 s; `/stream` answers at once and
 * streams a chunk every 100 ms until then; `/seen` says what the signal said then.
 */
const WORKER = `const seen = new Map();
const describe = (s) => {
  if (!s.aborted) return "not aborted";
  const r = s.reason;
  return \`aborted: \${Object.prototype.toString.call(r)} \${r?.name}: \${r?.message} (\${r?.code})\`;
};
export default {
  async fetch(request) {
    const u = new URL(request.url);
    const id = u.searchParams.get("id");
    if (u.pathname.endsWith("/hold")) {
      const { signal } = request;
      seen.set(id, "holding");
      await new Promise((resolve) => {
        signal.addEventListener("abort", resolve, { once: true });
        setTimeout(resolve, 5000);
      });
      seen.set(id, describe(signal));
      return new Response("held");
    }
    if (u.pathname.endsWith("/stream")) {
      const { signal } = request;
      seen.set(id, "holding");
      let timer;
      const body = new ReadableStream({
        start(c) {
          let i = 0;
          timer = setInterval(() => c.enqueue(new TextEncoder().encode(\`chunk \${i++}\\n\`)), 100);
          const end = () => {
            clearInterval(timer);
            seen.set(id, describe(signal));
            try { c.close(); } catch {}
          };
          signal.addEventListener("abort", end, { once: true });
          setTimeout(end, 5000);
        },
        cancel() { clearInterval(timer); },
      });
      return new Response(body);
    }
    if (u.pathname.endsWith("/seen")) return new Response(seen.get(id) ?? "not yet");
    return new Response("not found", { status: 404 });
  },
};`;

let code: string | undefined;
async function bundle(): Promise<string> {
  if (code) return code;
  const dir = mkdtempSync(join(tmpdir(), "request-signal-"));
  writeFileSync(join(dir, "index.js"), WORKER);
  code = await bundleWorkerForBrowser(join(dir, "index.js"));
  return code;
}

/** The tab serves the project's only shard; requests go through the ServiceWorker's router. */
async function openTab(page: Page, name: string, compatibility_flags: string[]) {
  await page.goto("/tabs/index.html");
  await page.waitForFunction(
    () => document.body.dataset.ready === "true" || document.body.dataset.error,
  );
  expect(await page.evaluate(() => document.body.dataset.error ?? null)).toBeNull();
  const config = { name, main: "index.js", compatibility_date: "2026-12-01", compatibility_flags };
  await page.evaluate((j) => (window as any).__join(j), {
    name,
    shards: 1,
    config,
    code: await bundle(),
  });
  await expect.poll(() => page.evaluate(() => document.body.dataset.owned ?? "")).toBe("0");
}

const seen = (page: Page, name: string, id: string) =>
  page.evaluate(async ([n, i]) => (await fetch(`/tabs/app/${n}/seen?id=${i}`)).text(), [
    name,
    id,
  ] as const);

/**
 * The page fetches `path` and gives up on it (its fetch's signal aborts) once the Worker holds it,
 * after reading the first chunk of a body the Worker streams; then waits until the Worker is done
 * with it. What the Worker's `request.signal` said then, and how the page's fetch ended.
 */
async function abandon(
  page: Page,
  name: string,
  path: "hold" | "stream",
  id: string,
  { tornDown = false } = {},
) {
  await page.evaluate(
    ([n, p, i]) => {
      const gone = new AbortController();
      let reading!: () => void;
      const read = new Promise<void>((r) => (reading = r));
      const ended = (async () => {
        try {
          const res = await fetch(`/tabs/app/${n}/${p}?id=${i}`, { signal: gone.signal });
          if (p === "hold") return `answered ${res.status}`;
          const reader = res.body!.getReader();
          await reader.read();
          reading();
          while (!(await reader.read()).done);
          return "read to its end";
        } catch (e) {
          return (e as Error).name;
        }
      })();
      (window as any).__abandoned = { gone, read, ended };
    },
    [name, path, id] as const,
  );
  await expect.poll(() => seen(page, name, id)).toBe("holding");
  const ended = await page.evaluate(async (p) => {
    const a = (window as any).__abandoned;
    if (p === "stream") await a.read;
    a.gone.abort();
    return (await a.ended) as string;
  }, path);
  // An event whose code nothing tells of it (no `enable_request_signal`) is torn down instead:
  // its timers never fire, so the Worker never says what its signal said (as workerd serve's,
  // statewalker/cellb.dev#547); past the 5 s its timer would have waited, it is still holding.
  if (tornDown) await page.waitForTimeout(6_000);
  else await expect.poll(() => seen(page, name, id), { timeout: 15_000 }).not.toBe("holding");
  return { worker: await seen(page, name, id), page: ended };
}

const DISCONNECTED = "aborted: [object DOMException] AbortError: The client has disconnected (20)";
const GAVE_UP = "AbortError";

test("a streamed answer the page gives up on aborts the Worker's request.signal", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const name = `signal-${Date.now().toString(36)}`;
  await openTab(page, name, []);
  expect(await abandon(page, name, "stream", "a")).toEqual({ worker: DISCONNECTED, page: GAVE_UP });
});

test("with disable_request_signal, the signal of a streamed answer the page gives up on stays", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const name = `no-signal-${Date.now().toString(36)}`;
  await openTab(page, name, ["disable_request_signal"]);
  // Its signal never aborts, and its 5 s timer goes with the event's teardown.
  expect(await abandon(page, name, "stream", "a", { tornDown: true })).toEqual({
    worker: "holding",
    page: GAVE_UP,
  });
});

test("a request the page gives up on before its answer: Chromium does not tell the ServiceWorker", async ({
  page,
  browserName,
}) => {
  // What another browser tells its ServiceWorker is not measured: Chromium's is the gap pinned.
  test.skip(browserName !== "chromium", "a gap measured in Chromium");
  test.setTimeout(120_000);
  const name = `held-${Date.now().toString(36)}`;
  await openTab(page, name, []);
  // workerd's: DISCONNECTED. The Worker answers after its 5 s, and the page never reads it.
  expect(await abandon(page, name, "hold", "a")).toEqual({ worker: "not aborted", page: GAVE_UP });
});
