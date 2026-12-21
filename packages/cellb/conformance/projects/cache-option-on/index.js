// A RequestInit's `cache` by cache_option_enabled (on from compatibility date 2024-11-11,
// cache_option_disabled turns it off): without it, workerd refuses the field wherever a
// RequestInit is read (RequestInitializerDict::validate), in `new Request()` and `fetch()` alike.
const show = (e) => ({ type: e?.constructor?.name ?? typeof e, message: e?.message ?? String(e) });

export default {
  async fetch() {
    const out = {};
    try {
      new Request("https://example.com/", { cache: "no-store" });
      out.request = "taken";
    } catch (e) {
      out.request = show(e);
    }
    try {
      new Request("https://example.com/", { cache: undefined });
      out.undefinedCache = "taken";
    } catch (e) {
      out.undefinedCache = show(e);
    }
    // A Request as the init is no RequestInitializerDict: its cache mode is copied, never refused.
    try {
      new Request("https://example.com/", new Request("https://example.com/b"));
      out.requestInit = "taken";
    } catch (e) {
      out.requestInit = show(e);
    }
    // Only where the field is refused: a fetch that takes it would go to the network.
    if (out.request !== "taken") {
      let returned = false;
      try {
        const sent = fetch("https://example.com/", { cache: "no-store" });
        returned = true;
        await sent;
        out.fetch = "fetched";
      } catch (e) {
        out.fetch = { returned, ...show(e) };
      }
    }
    return Response.json(out);
  },
};
