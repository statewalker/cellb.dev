import * as workers from "cloudflare:workers";
import {
  DurableObject,
  exports as moduleExports,
  RpcPromise,
  RpcProperty,
  RpcStub,
  RpcTarget,
  ServiceStub,
  tracing,
} from "cloudflare:workers";

export class Notes extends DurableObject {
  async put(value) {
    await this.ctx.storage.put("v", value);
    return this.ctx.id.toString();
  }
  async get() {
    return { v: (await this.ctx.storage.get("v")) ?? null, id: this.ctx.id.toString() };
  }
}

class Counter extends RpcTarget {
  n = 0;
  add(x) {
    this.n += x;
    return this.n;
  }
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path === "/names") {
      const stub = new RpcStub(new Counter());
      const call = stub.add(2);
      const out = {
        kinds: [typeof RpcStub, typeof RpcPromise, typeof RpcProperty, typeof ServiceStub],
        instances: [stub instanceof RpcStub, call instanceof RpcPromise, stub.add instanceof RpcProperty],
        result: await call,
        restore: typeof workers.restore,
        // The surface every workerd with tracing has (newer ones add setAttributes, links…).
        span: tracing.enterSpan(
          "work",
          (span, a, b) => {
            span.setAttribute("k", 1);
            span.end();
            return { args: a + b, traced: span.isTraced };
          },
          2,
          3,
        ),
      };
      return Response.json(out);
    }
    if (path === "/exports") {
      const ns = ctx.exports.Notes;
      const id = await ns.getByName("ada").put("one");
      const viaModule = await moduleExports.Notes.getByName("ada").get();
      const viaId = await ns.get(ns.idFromName("ada")).get();
      return Response.json({
        methods: ["getByName", "idFromName", "idFromString", "newUniqueId", "get"].map((m) => typeof ns[m]),
        sameId: id === viaModule.id && id === ns.idFromName("ada").toString(),
        viaModule: viaModule.v,
        viaId: viaId.v,
        other: (await ns.getByName("bob").get()).v,
      });
    }
    return new Response("not found", { status: 404 });
  },
};
