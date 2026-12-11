import { DurableObject } from "cloudflare:workers";
import nodeProcess, { env as nodeEnv } from "node:process";
import dep from "./dep.cjs";

// What this Worker reads from process.env, through the global, `node:process`'s default and its
// named `env`, next to `env` from the runtime.
export class Fragment extends DurableObject {
  fetch() {
    return Response.json({
      global: process.env.LABEL ?? null,
      imported: nodeProcess.env.LABEL ?? null,
      named: nodeEnv.LABEL ?? null,
      cjs: dep.label(),
      cjsEmitter: dep.emitter,
      env: this.env.LABEL,
      onlyA: process.env.ONLY_A ?? null,
      onlyB: process.env.ONLY_B ?? null,
    });
  }
}

export default {
  fetch(request, env) {
    // Reached through the test router (test/fragment-router.ts): to this fragment's object, named
    // by the fragment id the router passes. The routing is the client's, not the engine's.
    const routedTo = request.headers.get("x-fragment-id");
    if (routedTo) return env.FRAGMENT.getByName(routedTo).fetch(request);
    return new Response("not a fragment route", { status: 404 });
  },
};
