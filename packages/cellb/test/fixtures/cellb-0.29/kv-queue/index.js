// KV entries with metadata, an expiration and large values, and messages left in a queue
// that has no consumer: what CellB 0.29.0 kept of them stays in its cells.
const bytes = (n) => new Uint8Array(n).map((_, i) => i % 251);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    switch (url.pathname) {
      case "/write": {
        await env.KV.put("plain", "v");
        await env.KV.put("meta", "with metadata", { metadata: { m: 1, city: "東京" } });
        await env.KV.put("expiring", "until 2100", { expiration: 4102444800 });
        await env.KV.put("both", "b", { expiration: 4102444800, metadata: { n: 2 } });
        // over workerd's inline limit (64 KiB), under celld's (1 MiB): in the cell
        await env.KV.put("large", bytes(100_000));
        // over celld's: a blob in the node's files, which a fleet node kept in memory
        await env.KV.put("blob", bytes(1_500_000));
        await env.Q.send("hello");
        await env.Q.send({ a: 1 });
        await env.Q.send("as text", { contentType: "text" });
        await env.Q.send(new Map([["k", 1]]), { contentType: "v8" });
        await env.Q.sendBatch([
          { body: new Uint8Array([1, 2, 3]), contentType: "bytes" },
          { body: [1, 2] },
        ]);
        return Response.json({ ok: true });
      }
    }
    return new Response("?", { status: 404 });
  },
};
