// A process whose one WebSocket is half-open when its host closes: the client sent its close,
// and the hibernatable object never replies, as workerd's legacy hibernation manager does not by
// itself. `host.close()` must end the socket so that the process exits: its client end then
// closes as a dropped connection does (statewalker/cellb.dev#579). Runs on Node and on Bun.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.versions.bun) {
  const hook = `export async function resolve(s, c, next) {
  try { return await next(s, c); } catch (e) {
    if (s.startsWith(".") && s.endsWith(".js")) return next(s.slice(0, -3) + ".ts", c);
    throw e;
  }
}`;
  register(`data:text/javascript,${encodeURIComponent(hook)}`);
}
const { createFragmentHost } = await import(new URL("../../src/node.ts", import.meta.url).href);

const dir = mkdtempSync(join(tmpdir(), "half-open-"));
writeFileSync(
  join(dir, "wrangler.jsonc"),
  JSON.stringify({
    name: "half-open",
    main: "worker.js",
    compatibility_date: "2025-06-01",
    durable_objects: { bindings: [{ name: "ROOM", class_name: "Room" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["Room"] }],
  }),
);
writeFileSync(
  join(dir, "worker.js"),
  `import { DurableObject } from "cloudflare:workers";
export class Room extends DurableObject {
  async fetch() {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, message) {
    ws.send(message);
  }
  // No reply to the client's close.
  async webSocketClose() {}
}
export default { fetch: (request, env) => env.ROOM.getByName("a").fetch(request) };
`,
);

const host = createFragmentHost({ ingress: "app" });
try {
  await host.add("app", dir);
  const res = await host.fetch(
    new Request("http://localhost/", { headers: { Upgrade: "websocket" } }),
  );
  const ws = res.webSocket;
  ws.accept();
  const closed = new Promise((r) =>
    ws.addEventListener("close", (e) => r(`close ${e.code} ${e.reason} ${e.wasClean}`)),
  );
  const echo = new Promise((r) => ws.addEventListener("message", (e) => r(e.data), { once: true }));
  ws.send("hi");
  console.log(`echo ${await echo}`);
  ws.close();
  await host.close();
  const late = new Promise((r) => setTimeout(() => r("no close event"), 2_000).unref());
  console.log(await Promise.race([closed, late]));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
