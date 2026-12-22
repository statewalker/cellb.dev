// `redirect: "error"` by date (fetch_redirect_error, on from 2026-12-22): a Request takes it, and
// a Fetcher refuses the redirect it is answered (statewalker/cellb.dev#274).
const describe = (e) => ({ name: e.name, message: e.message });

async function attempt(f) {
  try {
    return await f();
  } catch (e) {
    return describe(e);
  }
}

export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    if (u.pathname === "/to")
      return new Response(null, { status: 302, headers: { location: "/end" } });
    if (u.pathname === "/end") return new Response("end");
    return Response.json({
      request: await attempt(() => new Request("https://example.com/", { redirect: "error" }).redirect),
      copy: await attempt(
        () => new Request(new Request("https://example.com/", { redirect: "error" })).redirect,
      ),
      fetcher: await attempt(async () => {
        const r = await ctx.exports.default.fetch("https://example.com/to", { redirect: "error" });
        return { status: r.status };
      }),
      followed: await attempt(async () => {
        const r = await ctx.exports.default.fetch("https://example.com/to");
        return { status: r.status, redirected: r.redirected, body: await r.text() };
      }),
    });
  },
};
