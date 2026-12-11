// Run by p61b-runtimes-route.test.ts under Bun: the fragment host's `/runtimes/<user>/<name>/…`
// route (statewalker/cellb.dev#443), HTTP, a hibernatable socket, two names and a wake after
// hibernation. Prints one JSON line of what it saw.
import { createFragmentHost } from "../src/node.js";

const kernel = process.argv[2];
const host = createFragmentHost({
  appRuntime: { fragment: "org.example.kernel", binding: "APP_RUNTIME" },
  hibernateAfterMs: 1_000,
});
const get = async (path: string) => {
  const res = await host.fetch(new Request(`http://localhost${path}`));
  return res.status === 200 ? await res.json() : res.status;
};
try {
  await host.add("org.example.kernel", kernel, { entry: "FRAGMENT" });
  const ns = host.project("org.example.kernel")?.runtime.env.APP_RUNTIME as {
    idFromName(n: string): { toString(): string };
  };
  const http = await get("/runtimes/alice/work/x");
  const bob = await get("/runtimes/bob/work/x");
  const res = await host.fetch(
    new Request("http://localhost/runtimes/alice/work/ws", { headers: { Upgrade: "websocket" } }),
  );
  const ws = (res as Response & { webSocket: any }).webSocket;
  ws.accept();
  const next = () =>
    new Promise<any>((r) =>
      ws.addEventListener("message", (e: { data: string }) => r(JSON.parse(e.data)), {
        once: true,
      }),
    );
  let reply = next();
  ws.send("hi");
  const socket = await reply;
  await new Promise((r) => setTimeout(r, 2_300));
  reply = next();
  ws.send("again");
  const woke = await reply;
  const after = await get("/runtimes/alice/work/x");
  const other = await get("/runtimes/alice%2Fwork/x/y");
  ws.close();
  console.log(
    JSON.stringify({
      http,
      bob,
      socket,
      woke,
      after,
      other,
      ids: {
        alice: ns.idFromName("alice/work").toString(),
        bob: ns.idFromName("bob/work").toString(),
      },
    }),
  );
} finally {
  await host.close();
}
