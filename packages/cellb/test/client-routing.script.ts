// Run by p61c-client-routing.test.ts under Bun: the client-routing scenario (statewalker/cellb.dev#447)
// on CellB's fragment host, `front` its ingress. Prints the transcript as one JSON line.
import { join } from "node:path";
import { createFragmentHost } from "../src/node.js";
import { clientRoutingScenario } from "./client-routing-scenario.js";

const fixtures = process.argv[2];
const host = createFragmentHost({ ingress: "front" });
try {
  for (const id of ["front", "kernel", "notes"]) await host.add(id, join(fixtures, id));
  const transcript = await clientRoutingScenario({
    async get(path) {
      const res = await host.fetch(new Request(`http://localhost${path}`));
      return { status: res.status, body: await res.text() };
    },
    async ask(path, message) {
      const res = await host.fetch(
        new Request(`http://localhost${path}`, { headers: { Upgrade: "websocket" } }),
      );
      // biome-ignore lint/suspicious/noExplicitAny: a Workers WebSocket
      const ws = (res as any).webSocket;
      ws.accept();
      const reply = new Promise<string>((r) =>
        ws.addEventListener("message", (e: { data: unknown }) => r(String(e.data)), { once: true }),
      );
      ws.send(message);
      try {
        return await reply;
      } finally {
        ws.close();
      }
    },
  });
  console.log(JSON.stringify(transcript));
} finally {
  await host.close();
}
