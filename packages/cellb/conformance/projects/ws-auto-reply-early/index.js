// Whether an end of a WebSocketPair replies to a close frame by itself
// (web_socket_auto_reply_to_close, on from 2026-04-07) or leaves the reply to its own close()
// (workerd's half-open mode, the default before), and how accept({ allowHalfOpen }) changes it.
// The same code runs under four configurations (ws-auto-reply*). Each run closes the server end
// and logs, in order, what both ends see. A hibernatable end (ctx.acceptWebSocket) never replies
// by itself, whatever the date: its webSocketClose() handler's close() is the reply.
import { DurableObject } from "cloudflare:workers";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Resolves on `ws`'s next `type` event, or after `ms` without one: each step waits for the
 * events it expects (so a loaded host keeps the order), and for a while where none may come.
 */
const next = (ws, type, ms) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    ws.addEventListener(
      type,
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      { once: true },
    );
  });

/** Until the Room has seen its webSocketClose() (at most `ms`). */
async function closeSeen(stub, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) {
    const seen = await stub.lastClose();
    if (seen !== "no webSocketClose") return seen;
  }
  return stub.lastClose();
}

export class Room extends DurableObject {
  async fetch() {
    const [client, server] = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketClose(ws, code, reason, wasClean) {
    this.seen = `webSocketClose ${code} ${JSON.stringify(reason)} wasClean=${wasClean} readyState=${ws.readyState}`;
    if (reason === "reply") ws.close(4002, "from handler");
  }
  async lastClose() {
    return this.seen ?? "no webSocketClose";
  }
}

/** Closes the client end of a hibernatable socket of a Room; `reason` "reply" asks for the handler's reply. */
async function hibernatable(env, reason) {
  const log = [];
  const stub = env.ROOM.get(env.ROOM.idFromName(reason));
  const res = await stub.fetch("http://room/", { headers: { Upgrade: "websocket" } });
  const ws = res.webSocket;
  ws.accept();
  ws.addEventListener("close", (e) =>
    log.push(`client close ${e.code} ${JSON.stringify(e.reason)} wasClean=${e.wasClean} readyState=${ws.readyState}`),
  );
  const replied = next(ws, "close", reason === "reply" ? 5000 : 300);
  ws.close(4000, reason);
  const seen = await closeSeen(stub, 5000);
  await replied;
  log.push(`client readyState=${ws.readyState}`);
  log.push(seen);
  return log;
}

/** `label: ok`, or the error the call threw. */
function attempt(label, fn) {
  try {
    fn();
    return `${label}: ok`;
  } catch (e) {
    return `${label}: ${e.name}: ${e.message}`;
  }
}

/** A pair whose ends are accepted by `acceptClient`/`acceptServer`; `onClientClose` runs in the client's close listener. */
async function run({ acceptClient = (ws) => ws.accept(), onClientClose, closeArgs = [4000, "bye"] } = {}) {
  const log = [];
  const [client, server] = new WebSocketPair();
  log.push(attempt("client accept", () => acceptClient(client)));
  server.accept();
  for (const [name, ws] of [["client", client], ["server", server]]) {
    ws.addEventListener("message", (e) => log.push(`${name} message ${e.data} readyState=${ws.readyState}`));
    ws.addEventListener("close", (e) => {
      log.push(`${name} close ${e.code} ${JSON.stringify(e.reason)} wasClean=${e.wasClean} readyState=${ws.readyState}`);
      if (name === "client") onClientClose?.(client, e, log);
    });
  }
  const clientClosed = next(client, "close", 5000);
  const serverClosed = next(server, "close", 5000);
  server.close(...closeArgs);
  log.push(`server after close() readyState=${server.readyState}`);
  // The client always gets the close frame; the server's close event comes once it replied.
  await clientClosed;
  if (client.readyState === 3) await serverClosed;
  else await sleep(50);
  log.push(`settled client=${client.readyState} server=${server.readyState}`);
  const delivered = next(server, "message", 5000);
  const sent = attempt("client send", () => client.send("late"));
  log.push(sent);
  if (sent.endsWith(": ok")) await delivered;
  log.push(attempt("client close", () => client.close(4001, "reply")));
  log.push(`client after close() readyState=${client.readyState}`);
  if (server.readyState !== 3) await serverClosed;
  else await sleep(50);
  log.push(`final client=${client.readyState} server=${server.readyState}`);
  log.push(attempt("client send again", () => client.send("later")));
  return log;
}

/** What `accept(options)` with `options` makes of the client end: the readyState its close event sees. */
async function acceptedWith(options) {
  const [client, server] = new WebSocketPair();
  let error;
  try {
    client.accept(options);
  } catch (e) {
    error = `${e.name}: ${e.message}`;
  }
  if (error) return error;
  server.accept();
  const seen = new Promise((resolve) => {
    client.addEventListener("close", () => resolve(client.readyState));
    setTimeout(() => resolve("no close event"), 5000);
  });
  server.close(1000);
  return seen;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    switch (url.pathname) {
      case "/hibernatable":
        return Response.json(await hibernatable(env, "bye"));
      case "/hibernatable-reply":
        return Response.json(await hibernatable(env, "reply"));
      case "/default":
        return Response.json(await run());
      case "/half-open":
        return Response.json(await run({ acceptClient: (ws) => ws.accept({ allowHalfOpen: true }) }));
      case "/no-half-open":
        return Response.json(await run({ acceptClient: (ws) => ws.accept({ allowHalfOpen: false }) }));
      case "/no-code":
        return Response.json(await run({ closeArgs: [] }));
      case "/reply-in-listener":
        return Response.json(
          await run({
            onClientClose: (ws, e, log) => {
              log.push(attempt("listener send", () => ws.send("in listener")));
              log.push(attempt("listener close", () => ws.close(e.code, e.reason)));
              log.push(`listener after close() readyState=${ws.readyState}`);
            },
          }),
        );
      case "/options": {
        const out = {};
        for (const [name, options] of [
          ["none", undefined],
          ["empty", {}],
          ["undefined", { allowHalfOpen: undefined }],
          ["null", { allowHalfOpen: null }],
          ["one", { allowHalfOpen: 1 }],
          ["zero", { allowHalfOpen: 0 }],
          ["string", { allowHalfOpen: "yes" }],
          ["emptyString", { allowHalfOpen: "" }],
        ])
          out[name] = await acceptedWith(options);
        return Response.json(out);
      }
    }
    return new Response("not found", { status: 404 });
  },
};
