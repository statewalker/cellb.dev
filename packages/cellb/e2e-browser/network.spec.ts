import { expect, test } from "@playwright/test";

// Worker code's internet service in a tab, as `workerd serve` builds it from a wrangler
// configuration: fetch(), connect() and new WebSocket(url) to a loopback or private address fail
// with workerd's errors; the host opens them with `network: { allow: ["public", "private"] }`.
// A tab cannot resolve names, so it refuses what it can tell: IP literals and `localhost`.
const WORKER = `
import { connect } from "cloudflare:sockets";
const describe = (e) => ({ name: e?.name, message: e?.message });
export default {
  async fetch(req) {
    const u = new URL(req.url);
    const t = u.searchParams.get("t");
    try {
      if (u.pathname === "/fetch") {
        const r = await fetch(t);
        return Response.json({ status: r.status });
      }
      if (u.pathname === "/connect") {
        const s = connect(t);
        const opened = await s.opened.then(() => "opened", describe);
        return Response.json({ opened });
      }
      if (u.pathname === "/ws") {
        const ws = new WebSocket(t);
        const events = await new Promise((done) => {
          const seen = [];
          ws.addEventListener("error", (e) => seen.push({ type: "error", message: e.message }));
          ws.addEventListener("open", () => { seen.push({ type: "open" }); ws.close(); });
          ws.addEventListener("close", (e) => {
            seen.push({ type: "close", code: e.code, reason: e.reason });
            done(seen);
          });
        });
        return Response.json({ events, readyState: ws.readyState });
      }
    } catch (e) {
      return Response.json({ thrown: describe(e) });
    }
    return new Response("?", { status: 404 });
  },
};
`;
const SOURCES: [string, string][] = [
  [
    "/wrangler.jsonc",
    JSON.stringify({ name: "network", main: "src/index.js", compatibility_date: "2026-12-01" }),
  ],
  ["/src/index.js", WORKER],
].map(([p, t]) => [p, Buffer.from(t).toString("base64")]);

async function run(page: import("@playwright/test").Page, paths: string[], network?: object) {
  await page.goto("/load-project/");
  await page.waitForFunction(() => document.body.dataset.ready === "true");
  const data = `net-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const r = await page.evaluate((a) => (window as any).__loadProject(a), {
    sources: SOURCES,
    compile: "site",
    data,
    runs: [paths],
    network,
  });
  expect(r.ok, r.error).toBe(true);
  return (r.out[0] as { body: string }[]).map((x) => JSON.parse(x.body));
}

test("loopback and private addresses are refused, as workerd serve refuses them", async ({
  page,
}) => {
  const q = encodeURIComponent;
  const [loopback, local, priv, sock, ws] = await run(page, [
    `/fetch?t=${q("http://127.0.0.1:9/x")}`,
    `/fetch?t=${q("http://localhost:9/x")}`,
    `/fetch?t=${q("http://10.0.0.5/x")}`,
    `/connect?t=${q("127.0.0.1:9")}`,
    `/ws?t=${q("ws://127.0.0.1:9/")}`,
  ]);
  expect(loopback.thrown.message).toBe(
    "Network connection failed: connecting to 127.0.0.1:9 is not allowed",
  );
  expect(local.thrown.message).toBe(
    "Network connection failed: connecting to localhost:9 is not allowed",
  );
  expect(priv.thrown.message).toBe(
    "Network connection failed: connecting to 10.0.0.5:80 is not allowed",
  );
  expect(sock.opened).toEqual({
    name: "Error",
    message: "proxy request failed, cannot connect to the specified address",
  });
  expect(ws.readyState).toBe(3);
  expect(ws.events.map((e: { type: string }) => e.type)).toEqual(["error", "close"]);
  expect(ws.events[0].message).toMatch(/^Uncaught Error: internal error; reference = /);
  expect(ws.events[1]).toEqual({
    type: "close",
    code: 1006,
    reason: "Failed to establish websocket connection",
  });
});

test('the host opens them with network: { allow: ["public", "private"] }', async ({ page }) => {
  await page.goto("/load-project/");
  const self = new URL("/load-project/", page.url()).href;
  const [reached] = await run(page, [`/fetch?t=${encodeURIComponent(self)}`], {
    allow: ["public", "private"],
  });
  expect(reached).toEqual({ status: 200 });
});
