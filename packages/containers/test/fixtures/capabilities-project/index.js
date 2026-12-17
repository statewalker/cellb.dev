// A Durable Object that starts its container with capabilities (statewalker/statewalker-root#424):
// its own files at /data, a fetch capability (a gateway in the cell) and an rpc service. Every
// file operation of the guest on /data is recorded as the FilesApi receives it.
import { DurableObject } from "cloudflare:workers";
import { MemFilesApi } from "@statewalker/webrun-files-mem";

class Caps extends DurableObject {
  files = new MemFilesApi();
  ops = [];

  async fetch(request) {
    const { argv } = await request.json();
    const c = this.ctx.container;
    if (!c.running) {
      await this.files.write("/in.txt", [new TextEncoder().encode("from the cell")]);
      const ops = this.ops;
      const recorded = new Proxy(this.files, {
        get(target, key) {
          const value = target[key];
          if (typeof value !== "function") return value;
          return (...args) => {
            ops.push(`${String(key)} ${args[0]}`);
            return value.apply(target, args);
          };
        },
      });
      await c.start({
        capabilities: {
          files: [{ path: "/data", files: recorded }],
          fetch: { fetch: async (req) => new Response(`gateway saw ${req.method} ${req.url}`) },
          rpc: { cell: { name: () => this.ctx.id.name } },
        },
      });
    }
    const run = await c.exec(argv);
    const chunks = [];
    for await (const chunk of this.files.read("/out.txt")) chunks.push(...chunk);
    return Response.json({
      ...run,
      capabilities: c.capabilities,
      out: new TextDecoder().decode(new Uint8Array(chunks)),
      ops: this.ops,
    });
  }
}

export class PyCaps extends Caps {}
export class JsCaps extends Caps {}

export default {
  fetch: (request, env) =>
    env[new URL(request.url).searchParams.get("class")].getByName("a").fetch(request),
};
