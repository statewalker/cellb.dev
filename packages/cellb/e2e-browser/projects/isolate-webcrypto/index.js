// A loaded Worker, in its isolate, seals with `additionalData: undefined` (statewalker/cellb.dev#655).
const CHILD = `
export default {
  async fetch() {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    const algorithm = { name: "AES-GCM", iv: new Uint8Array(12), additionalData: undefined };
    const sealed = await crypto.subtle.encrypt(algorithm, key, new Uint8Array(3));
    return new Response(String(sealed.byteLength));
  }
}`;
export default {
  fetch(request, env) {
    const child = env.LOADER.get("webcrypto", () => ({
      compatibilityDate: "2026-01-01",
      mainModule: "child.js",
      modules: { "child.js": CHILD },
    }));
    return child.getEntrypoint().fetch(request);
  },
};
