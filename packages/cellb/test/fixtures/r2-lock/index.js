// test/p519-r2-store-lock.test.ts: a create-only put, run by two runtimes over one data
// directory; exactly one of them may win each key.
export default {
  async fetch(request, env) {
    const key = new URL(request.url).pathname.slice(1);
    const put = await env.A.put(key, "x", { onlyIf: { etagDoesNotMatch: "*" } });
    return new Response(put ? "won" : "lost");
  },
};
