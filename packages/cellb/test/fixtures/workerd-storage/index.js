// The requests test/p08h-workerd-kv-queue-storage.test.ts runs on workerd serve and on CellB, then
// compares what each stored under its data directory, and what each reads back (`/read`, also
// over the data workerd serve stored).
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
      // Metadata of any text: the binding sends it as the UTF-8 of its JSON, and the 1024-byte
      // limit counts those bytes.
      await env.KV.put("meta-euro", "e", { metadata: { n: "€", l: "é" } });
      await env.KV.put("meta-tokyo", "t", { metadata: { city: "東京", e: "😀" } });
      const tooLong = await env.KV.put("meta-long", "l", { metadata: { n: "€".repeat(340) } }).then(
        () => "stored",
        (e) => String(e),
      );
      return Response.json({ list: await env.KV.list(), tooLong });
    }
    if (step === "/read") {
      const keys = ["a", "meta-euro", "meta-tokyo"];
      const single = [];
      for (const k of keys) single.push(await env.KV.getWithMetadata(k));
      // The service's refusal of a bulk type names it in its status text, which carries any text
      // but a control character.
      const types = [];
      for (const type of ["€", "\x7f", "\x01"])
        types.push(await env.KV.get(["a"], { type }).then(() => "read", String));
      return Response.json({
        single,
        bulk: Object.fromEntries(await env.KV.getWithMetadata(keys)),
        list: await env.KV.list({ prefix: "meta-" }),
        types,
      });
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
