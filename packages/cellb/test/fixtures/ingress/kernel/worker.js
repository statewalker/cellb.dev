import { DurableObject } from "cloudflare:workers";

// How many times an AppRuntime object was built in this isolate: a wake builds it again.
let built = 0;

export class AppRuntime extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    built++;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.headers.get("upgrade") === "websocket") {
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

  // A hibernatable socket does not answer a close frame by itself, whatever the date: the reply
  // is its close() (statewalker/cellb.dev#274).
  async webSocketClose(ws) {
    ws.close();
  }
}

/** `<user>/<name>` from `<BASE>runtimes/<user>/<name>[/…]`: two decoded, non-empty segments. */
function runtimeName(pathname, base) {
  const prefix = `${base}runtimes/`;
  if (!pathname.startsWith(prefix)) return undefined;
  const [user, name] = pathname.slice(prefix.length).split("/");
  const segment = (raw) => {
    try {
      const s = decodeURIComponent(raw ?? "");
      return s && s !== "." && s !== ".." && !s.includes("/") ? s : undefined;
    } catch {
      return undefined;
    }
  };
  const u = segment(user);
  const n = segment(name);
  return u && n ? `${u}/${n}` : undefined;
}

export default {
  async fetch(request, env) {
    const name = runtimeName(new URL(request.url).pathname, env.BASE);
    if (!name) return new Response("kernel: not an app runtime's name", { status: 404 });
    return env.APP_RUNTIME.getByName(name).fetch(request);
  },
};
