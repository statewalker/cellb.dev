// Static assets with a Worker and no static routing: what `workerd serve` hands the Worker
// (`/cdn-cgi/` is no special path), and the warnings its assets service prints at startup
// about the bad `_redirects` and `_headers` lines below.
export default {
  async fetch(request) {
    const url = new URL(request.url);
    return new Response(`worker ${request.method} ${url.pathname}`, { status: 299 });
  },
};
