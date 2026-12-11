// The client's router: which Worker gets a request is decided here, not by the engine.
export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith(`${env.BASE}runtimes/`)) return env.KERNEL.fetch(request);
    if (pathname.startsWith(`${env.BASE}fragments/notes/`)) return env.NOTES.fetch(request);
    return new Response("front: no route", { status: 404 });
  },
};
