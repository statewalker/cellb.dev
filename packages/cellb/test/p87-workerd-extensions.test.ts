import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { loadNodeProject, nodeSqliteOpener } from "../src/node.js";

// statewalker/cellb.dev#282: workerd's own globals that its tests (and Workers) use, in the realm
// that runs a project: IdentityTransformStream, FixedLengthStream, crypto.DigestStream and
// Cloudflare.compatibilityFlags; and a cloudflare:sockets module that loads.

const WORKER = `
import { connect } from "cloudflare:sockets";
const bytes = (n) => new Uint8Array(n).fill(7);
async function pipe(stream, chunks) {
  const w = stream.writable.getWriter();
  const read = new Response(stream.readable).arrayBuffer();
  for (const c of chunks) await w.write(c);
  await w.close();
  return (await read).byteLength;
}
export default {
  async fetch() {
    const out = {};
    out.identity = await pipe(new IdentityTransformStream(), [bytes(3), bytes(2)]);
    out.fixedOk = await pipe(new FixedLengthStream(5), [bytes(3), bytes(2)]);
    out.fixedShort = await pipe(new FixedLengthStream(5), [bytes(4)]).then(String, (e) => e.name);
    out.fixedLong = await pipe(new FixedLengthStream(5), [bytes(6)]).then(String, (e) => e.name);
    const d = new crypto.DigestStream("SHA-256");
    const w = d.getWriter();
    await w.write(new TextEncoder().encode("ab"));
    await w.write(new TextEncoder().encode("c"));
    await w.close();
    out.digest = [...new Uint8Array(await d.digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    out.flags = {
      nodejs_compat: Cloudflare.compatibilityFlags.nodejs_compat,
      not_a_flag: Cloudflare.compatibilityFlags.not_a_flag ?? null,
    };
    try { connect("example.com:443"); out.connect = "connected"; } catch (e) { out.connect = String(e.message); }
    return Response.json(out);
  },
};`;

describe("P87 workerd's extensions in a project's realm", () => {
  it("IdentityTransformStream, FixedLengthStream, crypto.DigestStream, Cloudflare, cloudflare:sockets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p87-"));
    writeFileSync(join(dir, "worker.js"), WORKER);
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "p87",
        main: "worker.js",
        compatibility_date: "2026-01-01",
        compatibility_flags: ["nodejs_compat"],
      }),
    );
    const { runtime } = await loadNodeProject(dir, {
      openSql: nodeSqliteOpener(),
      files: new MemFilesApi(),
    });
    try {
      const got = await (await runtime.fetch(new Request("http://w/"))).json();
      expect(got).toEqual({
        identity: 5,
        fixedOk: 5,
        fixedShort: "TypeError",
        fixedLong: "TypeError",
        // SHA-256("abc")
        digest: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        flags: { nodejs_compat: true, not_a_flag: null },
        connect: "cloudflare:sockets is not supported by cellb",
      });
    } finally {
      await runtime.close();
    }
  }, 30_000);
});
