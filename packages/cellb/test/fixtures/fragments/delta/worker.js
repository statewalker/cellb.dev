import { DurableObject } from "cloudflare:workers";

// The fragment DO: calls gamma through its bindings, from Worker code.
export class Fragment extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/hello") return Response.json(await this.env.API.hello("delta"));
      if (url.pathname === "/count") return Response.json(await this.env.API.count());
      if (url.pathname === "/fetch") return this.env.GAMMA.fetch("http://gamma/p?q=1");
      if (url.pathname === "/upper")
        return new Response(await this.env.API.upper(new Response("one two").body));
      if (url.pathname === "/fail") return Response.json(await this.env.API.fail());
      if (url.pathname === "/function") {
        const f = await this.env.API.echo((x) => x + 1);
        return Response.json(await f(1));
      }
      if (url.pathname === "/keep") {
        await this.ctx.storage.put("account", await this.env.API.account("kept"));
        return new Response("kept");
      }
      if (url.pathname === "/kept")
        return new Response(await (await this.ctx.storage.get("account")).who());
      return new Response("not found", { status: 404 });
    } catch (e) {
      return Response.json({ error: { name: e.name, message: e.message } }, { status: 500 });
    }
  }
}

export default {
  fetch(request, env) {
    // Reached through the test router (test/fragment-router.ts): to this fragment's object, named
    // by the fragment id the router passes. The routing is the client's, not the engine's.
    const routedTo = request.headers.get("x-fragment-id");
    if (routedTo) return env.FRAGMENT.getByName(routedTo).fetch(request);
    return new Response("delta");
  },
};
