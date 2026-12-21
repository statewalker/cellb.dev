// The requests test/p08h-workerd-kv-queue-storage.test.ts runs on workerd serve and on CellB, then
// compares what each stored under its data directory.
export default {
  async fetch(req, env) {
    const step = new URL(req.url).pathname;
    if (step === "/kv") {
      await env.KV.put("a", "small", { metadata: { m: 1 } });
      await env.KV.put("big", "x".repeat(70_000));
      await env.KV.put("replaced", "y".repeat(80_000));
      await env.KV.put("replaced", "now inline");
      await env.KV.put("bytes", new Uint8Array([0, 1, 2, 255]));
      await env.KV.put("e", "expires", { expiration: 2_000_000_000 });
      await env.KV.put("gone", "soon");
      await env.KV.delete("gone");
      await env.KV.delete("never");
      await env.OTHER.put("k", JSON.stringify({ other: true }));
      return Response.json(await env.KV.list());
    }
    if (step === "/queue") {
      await env.Q.send({ hello: 1 }, { delaySeconds: 3600 });
      await env.Q.send("text", { contentType: "text", delaySeconds: 3600 });
      await env.Q.send(new Uint8Array([7, 8]), { contentType: "bytes", delaySeconds: 3600 });
      await env.Q.send(new Map([["v8", 1]]), { delaySeconds: 3600 });
      await env.Q.sendBatch(
        [
          { body: "one", contentType: "text" },
          { body: [2], contentType: "json" },
        ],
        { delaySeconds: 7200 },
      );
      return Response.json(await env.Q.metrics());
    }
    return new Response("?", { status: 404 });
  },
};
