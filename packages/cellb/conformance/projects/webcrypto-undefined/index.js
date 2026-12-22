// An algorithm's optional members given as `undefined` are absent, as WebIDL has it: Chromium's
// WebCrypto refuses them, workerd's (and Node.js's) does not (statewalker/cellb.dev#655).
const subtle = crypto.subtle;
const data = new TextEncoder().encode("sealed");
const iv = new Uint8Array(12);
const same = (buffer) => new TextDecoder().decode(buffer) === "sealed";
const attempt = (f) => f().catch((e) => e.name);

export default {
  async fetch() {
    const out = {};
    const aes = await subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
      "encrypt",
      "decrypt",
      "wrapKey",
      "unwrapKey",
    ]);
    for (const member of ["additionalData", "tagLength"]) {
      const gcm = { name: "AES-GCM", iv, [member]: undefined };
      out[member] = await attempt(async () => {
        const sealed = await subtle.encrypt(gcm, aes, data);
        const wrapped = await subtle.wrapKey("raw", aes, aes, gcm);
        const key = await subtle.unwrapKey("raw", wrapped, aes, gcm, "AES-GCM", false, ["decrypt"]);
        // The default is used: what one call wrote, another without the member reads.
        const opened = await subtle.decrypt({ name: "AES-GCM", iv }, key, sealed);
        return [same(opened), same(await subtle.decrypt(gcm, aes, sealed))];
      });
    }
    const rsa = await subtle.generateKey(
      {
        name: "RSA-OAEP",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      false,
      ["encrypt", "decrypt"],
    );
    const oaep = { name: "RSA-OAEP", label: undefined };
    out.label = await attempt(async () =>
      same(await subtle.decrypt(oaep, rsa.privateKey, await subtle.encrypt(oaep, rsa.publicKey, data))),
    );
    const hmac = { name: "HMAC", hash: "SHA-256", length: undefined };
    out.hmacGenerate = await attempt(
      async () => (await subtle.generateKey(hmac, false, ["sign"])).algorithm.length,
    );
    out.hmacImport = await attempt(
      async () => (await subtle.importKey("raw", data, hmac, false, ["sign"])).algorithm.length,
    );
    // Not absent: `null` is no BufferSource, and the caller's object is left as it was.
    out.nullData = await attempt(async () => {
      await subtle.encrypt({ name: "AES-GCM", iv, additionalData: null }, aes, data);
      return "encrypted";
    });
    out.untouched = "label" in oaep && "length" in hmac;
    return Response.json(out);
  },
};
