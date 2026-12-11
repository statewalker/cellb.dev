// The tests' router (statewalker/cellb.dev#447), an ingress fragment: client code, the same on
// any host. `…/fragments/<id>/<path>` goes to fragment `id` through the binding `ROUTES` names, at
// `/<path>`, naming it in `x-fragment-id`. Its configuration is made by test/fragment-router-config.ts.
export default {
  async fetch(request, env) {
    const routes = JSON.parse(env.ROUTES);
    const url = new URL(request.url);
    const at = url.pathname.indexOf("/fragments/");
    if (at < 0) return new Response("router: no route", { status: 404 });
    const rest = url.pathname.slice(at + "/fragments/".length);
    const slash = rest.indexOf("/");
    let id;
    try {
      id = decodeURIComponent(slash < 0 ? rest : rest.slice(0, slash));
    } catch {
      return new Response("router: not a fragment id", { status: 404 });
    }
    const binding = routes[id];
    if (!binding) return new Response(`no fragment "${id}" on this host`, { status: 404 });
    const inner = new URL(slash < 0 ? "/" : rest.slice(slash), url);
    inner.search = url.search;
    const headers = new Headers(request.headers);
    headers.set("x-fragment-id", id);
    try {
      return await env[binding].fetch(
        new Request(inner, {
          method: request.method,
          headers,
          body: request.body,
          ...(request.body ? { duplex: "half" } : {}),
        }),
      );
    } catch (e) {
      if (e?.name === "ServiceUnavailableError")
        return new Response(`fragment "${id}" is unavailable`, { status: 503 });
      throw e;
    }
  },
};
