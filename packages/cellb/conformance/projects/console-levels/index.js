// What a Worker writes at each level of its console, and a Durable Object: workerd writes
// console.log, info and debug on stdout, console.warn and error on stderr, where its own
// messages go too (statewalker/cellb.dev#537).
import { DurableObject } from "cloudflare:workers";

export class Desk extends DurableObject {
  async fetch() {
    console.log("the object logs");
    console.warn("the object warns", { id: "desk" });
    console.error("the object errs");
    return new Response("desk");
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/levels") {
      console.log("log %s", "line");
      console.info("info line");
      console.debug("debug line");
      console.warn("warn line", 1, true);
      console.error("error line %d of %s", 2, "two");
      return new Response("levels");
    }
    if (pathname === "/lines") {
      // Messages over several lines: a string of two, and an object too wide for one.
      console.warn("first line\nsecond line");
      console.error({
        desk: "a desk",
        drawers: [1, 2, 3],
        note: "a note long enough to print the object over several lines",
      });
      return new Response("lines");
    }
    if (pathname === "/object") return env.DESK.get(env.DESK.idFromName("desk")).fetch(request);
    return new Response("not found", { status: 404 });
  },
};
