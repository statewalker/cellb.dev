import { DurableObject } from "cloudflare:workers";
export class Counter extends DurableObject {
  increment(by) {
    console.log("in DO", { n: by });
    return by + 1;
  }
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/alarm") {
      await this.ctx.storage.setAlarm(Date.now() + 50);
    }
    console.warn("do fetch", req.url);
    return new Response("do", { headers: { "content-length": "2" } });
  }
  async alarm(info) {
    console.log("alarm", info.retryCount, 1.5, null, undefined, [1, "a"]);
  }
}
export default {
  async fetch(request, env, ctx) {
    const u = new URL(request.url);
    console.debug("debug line");
    console.info("info", 42, true);
    if (u.pathname === "/err") {
      console.error("boom", new Error("bad thing"));
      throw new Error("uncaught!");
    }
    const c = ctx.exports.Counter.getByName("a");
    if (u.pathname === "/alarm") {
      const r = await c.fetch("http://x/alarm");
      return new Response(await r.text());
    }
    const n = await c.increment(1);
    const r = await c.fetch("http://x/inner");
    return new Response(`n=${n} ${await r.text()}`);
  },
};
