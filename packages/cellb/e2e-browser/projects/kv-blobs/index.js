// Puts a value of `n` bytes under `key`, and reads its length back (null when there is none).
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const key = url.searchParams.get("key");
    try {
      if (url.pathname === "/put") {
        await env.KV.put(key, "x".repeat(Number(url.searchParams.get("n"))));
        return Response.json("put");
      }
      const value = await env.KV.get(key);
      return Response.json(value === null ? null : value.length);
    } catch (e) {
      return new Response(String(e?.stack ?? e), { status: 500 });
    }
  },
};
