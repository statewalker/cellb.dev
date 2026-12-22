// Puts `value` in the default cache under `key` (fresh for ten minutes), or matches it: its
// text, null for a miss.
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const key = new Request(`https://cache.example/${url.searchParams.get("key")}`);
    try {
      if (url.pathname === "/put") {
        const value = url.searchParams.get("value");
        await caches.default.put(
          key,
          new Response(value, { headers: { "cache-control": "max-age=600" } }),
        );
        return Response.json("put");
      }
      const hit = await caches.default.match(key);
      return Response.json(hit ? await hit.text() : null);
    } catch (e) {
      return new Response(String(e?.stack ?? e), { status: 500 });
    }
  },
};
