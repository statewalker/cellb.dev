// The global `importScripts` (no_global_importscripts, on from 2024-03-04): none with the flag;
// without it workerd defines one that is not implemented.
const describe = (e) => ({ name: e?.name, message: e?.message });

export default {
  async fetch() {
    const out = {
      bare: typeof importScripts,
      self: typeof self.importScripts,
      globalThis: typeof globalThis.importScripts,
    };
    if (typeof importScripts === "function") {
      out.name = importScripts.name;
      out.length = importScripts.length;
      try {
        importScripts("a.js");
        out.call = "ok";
      } catch (e) {
        out.call = describe(e);
      }
    }
    return Response.json(out);
  },
};
