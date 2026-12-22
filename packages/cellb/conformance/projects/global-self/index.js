// `self` is the Worker's global scope on workerd: the global object itself, from the module's
// first evaluation on and in every module, `self.self` and `globalThis.self` included, and what
// is written through it is a global (statewalker/cellb.dev#581).
import { fromAnotherModule } from "./lib/other.js";

const atLoad = typeof self === "undefined" ? "undefined" : self === globalThis;

export default {
  fetch() {
    self.__globalSelfWritten = 1;
    return Response.json({
      type: typeof self,
      isGlobal: self === globalThis,
      atLoad,
      selfSelf: self.self === self,
      globalSelf: globalThis.self === self,
      written: typeof __globalSelfWritten === "undefined" ? "undefined" : __globalSelfWritten,
      anotherModule: fromAnotherModule(),
      crypto: self.crypto === crypto,
      Cloudflare: self.Cloudflare === Cloudflare,
      fetch: typeof self.fetch,
      setTimeout: typeof self.setTimeout,
    });
  },
};
