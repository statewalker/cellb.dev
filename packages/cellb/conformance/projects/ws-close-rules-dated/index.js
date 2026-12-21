// WebSocket close() rules by compatibility flags: which codes an end may send (pedantic_wpt:
// 1000 and 3000-4999; else 1000-4999 but 1004-1006 and 1015), whether the reason may pass 123
// UTF-8 bytes (websocket_close_reason_byte_limit, on from 2026-03-03), and what the other end
// of the pair receives. The same code runs under three configurations (ws-close-rules*).
const CODES = [999, 1000, 1001, 1003, 1004, 1005, 1006, 1007, 1011, 1012, 1014, 1015, 1016, 2999, 3000, 4999, 5000];

/** A fresh accepted pair; `close` is called on [1], [0] reports the close event it gets. */
function attempt(...args) {
  const [client, server] = new WebSocketPair();
  client.accept();
  server.accept();
  const got = new Promise((resolve) => {
    client.addEventListener("close", (e) => resolve({ code: e.code, reasonBytes: new TextEncoder().encode(e.reason).length }));
    setTimeout(() => resolve("no close event"), 500);
  });
  try {
    server.close(...args);
  } catch (e) {
    return Promise.resolve(`${e.name}: ${e.message}`);
  }
  return got;
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/codes") {
      const out = {};
      for (const code of CODES) {
        const r = await attempt(code);
        out[code] = typeof r === "string" ? r : "ok";
      }
      return Response.json(out);
    }
    if (url.pathname === "/reasons") {
      return Response.json({
        exact123: await attempt(1000, "a".repeat(123)),
        over124: await attempt(1000, "a".repeat(124)),
        multibyte: await attempt(3000, "é".repeat(62)),
        long300: await attempt(4000, "b".repeat(300)),
        reasonOnly: await attempt(undefined, "why"),
      });
    }
    return new Response("not found", { status: 404 });
  },
};
