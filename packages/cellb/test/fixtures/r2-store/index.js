// The R2 calls whose stored files test/p274-r2-store-bytes.test.ts compares between
// `workerd serve --data-dir` and CellB, one step per path.
const part = (n, byte) => new Uint8Array(n).fill(byte);

export default {
  async fetch(request, env) {
    const step = new URL(request.url).pathname.slice(1);
    const { A, B } = env;
    switch (step) {
      case "put":
        await A.put("docs/a.txt", "alpha", {
          httpMetadata: {
            contentType: "text/plain",
            cacheControl: "max-age=60",
            contentDisposition: 'attachment; filename="é.txt"',
            cacheExpiry: new Date(1_800_000_000_000),
          },
          customMetadata: { owner: "ada", city: "Zürich ✓" },
        });
        await A.put("", new Uint8Array());
        await A.put("sha", "abc", {
          sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        });
        await A.put("gone", "x");
        await A.put("over", "first");
        await A.put("over", "second", { storageClass: "InfrequentAccess" });
        await B.put("ü/key", "in b");
        return new Response("ok");
      case "delete":
        await A.delete("gone");
        return new Response("ok");
      case "multipart": {
        const u = await A.createMultipartUpload("big.bin", {
          httpMetadata: { contentType: "application/x-test" },
          customMetadata: { parts: "2" },
        });
        const p1 = await u.uploadPart(1, part(5 * 1024 * 1024, 97));
        const p2 = await u.uploadPart(2, "tail");
        await u.complete([p1, p2]);
        const open = await B.createMultipartUpload("open.bin");
        await open.uploadPart(2, "second");
        await open.uploadPart(1, part(10, 98));
        return new Response("ok");
      }
      default:
        return new Response("no such step", { status: 404 });
    }
  },
};
