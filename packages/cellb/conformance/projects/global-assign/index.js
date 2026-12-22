// workerd's global object holds the timers and `self` as writable properties: an assignment
// through it (as fake timers make) is what the bare names read, and the other way round, while a
// module declaring such a name keeps its own (statewalker/cellb.dev#581, #582).
import { declared } from "./lib/declares.js";

const original = { setTimeout: globalThis.setTimeout, self: globalThis.self };

export default {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/declared") return Response.json(await declared());
    if (path === "/timers") {
      let called = 0;
      const counting = (...a) => {
        called++;
        return original.setTimeout(...a);
      };
      globalThis.setTimeout = counting;
      try {
        await new Promise((resolve) => setTimeout(resolve, 1));
        await new Promise((resolve) => self.setTimeout(resolve, 1));
        return Response.json({
          called,
          bare: setTimeout === counting,
          viaSelf: self.setTimeout === counting,
        });
      } finally {
        globalThis.setTimeout = original.setTimeout;
      }
    }
    if (path === "/self") {
      globalThis.self = 1;
      try {
        return Response.json({ bare: typeof self, viaGlobal: typeof globalThis.self });
      } finally {
        globalThis.self = original.self;
      }
    }
    return Response.json({ restored: self === globalThis && setTimeout === original.setTimeout });
  },
};
