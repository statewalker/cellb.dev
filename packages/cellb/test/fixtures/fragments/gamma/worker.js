import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

// The fragment DO: a counter its entrypoint reaches.
export class Fragment extends DurableObject {
  bump() {
    const n = (this.ctx.storage.kv.get("n") ?? 0) + 1;
    this.ctx.storage.kv.put("n", n);
    return n;
  }
}

// An entrypoint others get a stub of (statewalker/cellb.dev#651).
export class Account extends WorkerEntrypoint {
  who() {
    return `${this.env.LABEL} ${this.ctx.props.id}`;
  }
}

// The contract other fragments call.
export class Api extends WorkerEntrypoint {
  hello(name) {
    return `hello ${name} from ${this.env.LABEL}, props ${JSON.stringify(this.ctx.props)}`;
  }
  count() {
    return this.env.FRAGMENT.getByName("gamma").bump();
  }
  echo(value) {
    return value;
  }
  // A stream in, a stream out: the bytes upper-cased.
  upper(stream) {
    return stream
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(new TransformStream({ transform: (s, c) => c.enqueue(s.toUpperCase()) }))
      .pipeThrough(new TextEncoderStream());
  }
  fail() {
    throw new RangeError("gamma refused");
  }
  giveFunction() {
    return { f: () => 1 };
  }
  account(id) {
    return this.ctx.exports.Account({ props: { id } });
  }
}

export default {
  async fetch(request, env) {
    // Reached through the test router (test/fragment-router.ts): to this fragment's object, named
    // by the fragment id the router passes. The routing is the client's, not the engine's.
    const routedTo = request.headers.get("x-fragment-id");
    if (routedTo) return env.FRAGMENT.getByName(routedTo).fetch(request);
    const url = new URL(request.url);
    // A status text and header values of any text, as on workerd (statewalker/cellb.dev#530).
    if (url.pathname === "/text")
      return new Response("t", {
        status: 299,
        statusText: "€ é",
        headers: { "x-text": "€ 東京" },
      });
    return new Response(
      `${env.LABEL} default ${request.method} ${url.pathname}${url.search} ${await request.text()}`,
      { status: 201, headers: { "x-from": env.LABEL } },
    );
  },
};
