// workerd's `Cloudflare` global (global-scope.c++, getCompatibilityFlags): a frozen object with
// no prototype holding every enable flag of the schema, in its field order, as a boolean
// compiled from the project's date and flags (statewalker/cellb.dev#274).
import { flagsSeenByAnotherModule } from "./lib/other.js";

const attempt = (f) => {
  try {
    return f();
  } catch (e) {
    return `${e.name}: ${e.message}`;
  }
};
const attrs = (d) => d && [d.writable, d.enumerable, d.configurable];

export default {
  fetch(request) {
    const { pathname } = new URL(request.url);
    const flags = Cloudflare.compatibilityFlags;
    if (pathname === "/flags") {
      const names = Object.keys(flags);
      return Response.json({ names, on: names.filter((name) => flags[name]) });
    }
    if (pathname === "/shape") {
      const proto = Object.getPrototypeOf(Cloudflare);
      return Response.json({
        types: [...new Set(Object.values(flags).map((v) => typeof v))],
        prototype: Object.getPrototypeOf(flags) === null ? null : "object",
        frozen: Object.isFrozen(flags),
        flagAttrs: attrs(Object.getOwnPropertyDescriptor(flags, "nodejs_compat")),
        unknown: String(flags.no_such_flag),
        disableName: String(flags.no_nodejs_compat),
        same: flags === Cloudflare.compatibilityFlags,
        viaGlobalThis: globalThis.Cloudflare === Cloudflare,
        viaSelf: self.Cloudflare === Cloudflare,
        anotherModule: flagsSeenByAnotherModule() === flags,
        assign: attempt(() => {
          flags.nodejs_compat = false;
          return "assigned";
        }),
        add: attempt(() => {
          flags.mine = true;
          return "added";
        }),
        own: Object.keys(Cloudflare),
        cloudflareAttrs: attrs(Object.getOwnPropertyDescriptor(Cloudflare, "compatibilityFlags")),
        globalAttrs: attrs(Object.getOwnPropertyDescriptor(globalThis, "Cloudflare")),
        tag: Object.prototype.toString.call(Cloudflare),
        protoNames: Object.getOwnPropertyNames(proto),
        constructor: [
          proto.constructor.name,
          proto.constructor.length,
          proto.constructor.prototype === proto,
        ],
        call: attempt(() => proto.constructor()),
        construct: attempt(() => new proto.constructor()),
        instance: Cloudflare instanceof proto.constructor,
        json: JSON.parse(JSON.stringify(Cloudflare)).compatibilityFlags.nodejs_compat,
      });
    }
    if (pathname === "/clone") {
      // workerd's Cloudflare is a jsg resource that does not serialize: structuredClone() of it,
      // or of anything holding it, throws a DataCloneError naming its type
      // (statewalker/cellb.dev#561). Its flags are a plain object, cloned as one.
      const clone = (v) => {
        try {
          const c = structuredClone(v);
          return {
            cloned: Object.prototype.toString.call(c),
            plain: Object.getPrototypeOf(c) === Object.prototype,
            nodejs_compat: c.nodejs_compat,
            frozen: Object.isFrozen(c),
          };
        } catch (e) {
          return { name: e.name, message: e.message, code: e.code, dom: e instanceof DOMException };
        }
      };
      return Response.json({
        cloudflare: clone(Cloudflare),
        nested: clone({ cf: [Cloudflare] }),
        inMap: clone(new Map([["cf", Cloudflare]])),
        inSet: clone(new Set([Cloudflare])),
        afterAnError: clone([new Error("x"), Cloudflare]),
        flags: clone(flags),
      });
    }
    return new Response("not found", { status: 404 });
  },
};
