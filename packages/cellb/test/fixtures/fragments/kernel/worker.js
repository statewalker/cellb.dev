import { DurableObject } from "cloudflare:workers";

// How many times an AppRuntime object was built in this process: a wake after hibernation builds
// it again.
let built = 0;

// The app runtime: says which class and which name answered, counts in its storage, and keeps
// hibernatable sockets.
export class AppRuntime extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    built++;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/ws" && request.headers.get("upgrade") === "websocket") {
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    const n = (this.ctx.storage.kv.get("n") ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    return Response.json({
      class: "AppRuntime",
      name: this.ctx.id.name ?? null,
      id: this.ctx.id.toString(),
      path: url.pathname,
      search: url.search,
      n,
      built,
    });
  }

  async webSocketMessage(ws, message) {
    ws.send(
      JSON.stringify({
        class: "AppRuntime",
        name: this.ctx.id.name ?? null,
        id: this.ctx.id.toString(),
        message,
        built,
      }),
    );
  }
}

// Any other class of the project (a fragment instance's, say): never reachable at /runtimes/.
export class Fragment extends DurableObject {
  async fetch(request) {
    return Response.json({ class: "Fragment", path: new URL(request.url).pathname });
  }
}

export default {
  async fetch() {
    return new Response("the Worker's own fetch", { status: 200 });
  },
};
