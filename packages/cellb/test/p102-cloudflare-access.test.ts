// Cloudflare Access in front of a CellB host: `ctx.access` as a Worker has it on Cloudflare
// (developers.cloudflare.com/workers/configuration/cloudflare-access), and Access's JWT checked.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AccessTeam, accessIssuer, accessVerifier } from "../src/core/access.js";
import { type AccessOptions, loadProject, startProjectShards } from "../src/node.js";
import { parseServeArgs } from "../src/peer/fleet-node.js";

const AUD = "aud-of-the-app";
const b64 = (v: unknown) =>
  Buffer.from(v instanceof ArrayBuffer ? new Uint8Array(v) : JSON.stringify(v)).toString(
    "base64url",
  );
const RSA = {
  name: "RSASSA-PKCS1-v1_5",
  hash: "SHA-256",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
};

/** What a team's servers do: the signing keys, and who a JWT is of. */
class Team {
  url = "";
  reads = 0;
  down = false;
  keys = new Map<string, CryptoKeyPair>();
  cookies: (string | undefined)[] = [];
  server?: Server;
  async start() {
    await this.rotate("k1");
    this.server = createServer(async (req, res) => {
      if (this.down) return void res.writeHead(500).end();
      if (req.url === "/cdn-cgi/access/certs") {
        this.reads++;
        const keys = await Promise.all(
          [...this.keys].map(async ([kid, k]) => ({
            ...(await crypto.subtle.exportKey("jwk", k.publicKey)),
            kid,
          })),
        );
        return void res.end(JSON.stringify({ keys }));
      }
      this.cookies.push(req.headers.cookie);
      const jwt = /^CF_Authorization=(.+)$/.exec(req.headers.cookie ?? "")?.[1];
      const { email } = JSON.parse(Buffer.from(jwt?.split(".")[1] ?? "", "base64url").toString());
      if (!email) return void res.writeHead(400).end("{}");
      res.end(JSON.stringify({ email, groups: [{ id: "1", name: "staff" }] }));
    });
    await new Promise<void>((ok) => this.server?.listen(0, "127.0.0.1", ok));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async rotate(kid: string) {
    this.keys.set(
      kid,
      (await crypto.subtle.generateKey(RSA, false, ["sign", "verify"])) as CryptoKeyPair,
    );
  }
  async jwt(claims: object = {}, o: { kid?: string; head?: object; key?: string } = {}) {
    const { kid = "k1", head = {}, key = kid } = o;
    const now = Math.floor(Date.now() / 1000);
    const text = `${b64({ alg: "RS256", kid, ...head })}.${b64({
      iss: this.url,
      aud: [AUD],
      email: "alice@example.com",
      type: "app",
      iat: now,
      nbf: now,
      exp: now + 60,
      ...claims,
    })}`;
    const { privateKey } = this.keys.get(key) as CryptoKeyPair;
    return `${text}.${b64(await crypto.subtle.sign(RSA.name, privateKey, Buffer.from(text)))}`;
  }
}

const team = new Team();
let dir: string;
const closing: (() => unknown)[] = [];

const WORKER = `
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
export class Obj extends DurableObject { seen() { return typeof this.ctx.access; } }
export class Named extends WorkerEntrypoint {
  seen() { return typeof this.ctx.access; }
  fetch() { return new Response(typeof this.ctx.access); }
}
export default {
  async fetch(request, env, ctx) {
    const a = ctx.access;
    return Response.json({
      aud: a?.aud, kind: String(a), keys: a && Object.keys(a), identity: await a?.getIdentity(),
      object: await env.OBJ.getByName("a").seen(),
      entrypoint: await ctx.exports.Named.seen(),
      subrequest: await (await ctx.exports.Named.fetch(new Request(request))).text(),
    });
  },
};`;
const CLASS_WORKER = `
import { WorkerEntrypoint } from "cloudflare:workers";
export default class extends WorkerEntrypoint {
  async fetch() { return Response.json({ aud: this.ctx.access?.aud, identity: await this.ctx.access?.getIdentity() }); }
}`;
const DEV = { dev: { aud: "my-app", identity: { email: "admin@example.com" } } };

function project(name: string, worker: string, config: object = {}) {
  const at = join(dir, name);
  mkdirSync(join(at, "public"), { recursive: true });
  writeFileSync(join(at, "index.js"), worker);
  writeFileSync(join(at, "public", "x.txt"), "an asset");
  writeFileSync(
    join(at, "wrangler.json"),
    JSON.stringify({ name, main: "index.js", compatibility_date: "2026-12-01", ...config }),
  );
  return at;
}
const OBJ = {
  durable_objects: { bindings: [{ name: "OBJ", class_name: "Obj" }] },
  migrations: [{ tag: "v1", new_sqlite_classes: ["Obj"] }],
};

async function load(at: string, access?: AccessOptions) {
  const p = await loadProject(at, { access });
  closing.push(() => p.close());
  const get = (jwt?: string, path = "/") =>
    p.fetch(
      new Request(`http://app${path}`, { headers: jwt ? { "cf-access-jwt-assertion": jwt } : {} }),
    );
  return { ...p, get };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "cellb-access-"));
  await team.start();
});
afterAll(async () => {
  await Promise.all(closing.map((close) => close()));
  team.server?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("P102 Cloudflare Access: ctx.access", () => {
  it("a visitor Access signed in: aud and identity, for the Worker invoked and nothing it calls", async () => {
    const { get } = await load(project("signed", WORKER, OBJ), { team: team.url, aud: AUD });
    const jwt = await team.jwt();
    const res = await get(jwt);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      aud: AUD,
      kind: "[object AccessContext]",
      keys: ["aud"],
      identity: { email: "alice@example.com", groups: [{ id: "1", name: "staff" }] },
      object: "undefined",
      entrypoint: "undefined",
      subrequest: "undefined",
    });
    expect(team.cookies.at(-1)).toBe(`CF_Authorization=${jwt}`);
  });

  it("a service token, of whom Access says nothing: aud, no identity; a class entrypoint too", async () => {
    const { get } = await load(project("cls", CLASS_WORKER), { team: team.url, aud: ["x", AUD] });
    const res = await get(await team.jwt({ email: undefined, sub: "", common_name: "ci.access" }));
    expect(await res.json()).toEqual({ aud: AUD });
  });

  it("around Access nothing answers, the static assets neither", async () => {
    const at = project("assets", CLASS_WORKER, { assets: { directory: "public" } });
    const { get } = await load(at, { team: team.url, aud: AUD });
    expect((await get(undefined, "/x.txt")).status).toBe(403);
    expect((await get()).status).toBe(403);
    expect(await (await get(await team.jwt(), "/x.txt")).text()).toBe("an asset");
    expect(await (await get(await team.jwt())).json()).toMatchObject({ aud: AUD });
  });

  it("required: false lets a request without a JWT in, unsigned, but never a false one", async () => {
    const access = { team: team.url, aud: AUD, required: false };
    const { get } = await load(project("open", CLASS_WORKER), access);
    expect(await (await get()).json()).toEqual({});
    expect((await get("a.b.c")).status).toBe(403);
  });

  it("without the option there is no ctx.access, whatever the request or the project says", async () => {
    const { get, warnings } = await load(project("none", CLASS_WORKER, { access: DEV }));
    expect(await (await get(await team.jwt())).json()).toEqual({});
    expect(warnings.join()).toContain("access.dev");
  });

  it('"dev": the identity access.dev invents, as wrangler dev; nobody without the block', async () => {
    const dev = await load(project("dev", CLASS_WORKER, { access: DEV }), "dev");
    expect(await (await dev.get()).json()).toEqual({ aud: "my-app", identity: DEV.dev.identity });
    const nobody = await load(project("nobody", CLASS_WORKER), "dev");
    expect(await (await nobody.get()).json()).toEqual({});
    const noAud = project("noaud", CLASS_WORKER, { access: { dev: {} } });
    await expect(load(noAud, "dev")).rejects.toThrow("access.dev.aud");
  });

  it("each thread of a sharded project checks for itself", async () => {
    const p = await startProjectShards({
      dir: project("shards", WORKER, OBJ),
      shards: 2,
      access: { team: team.url, aud: AUD },
    });
    closing.push(() => p.close());
    const headers = { "cf-access-jwt-assertion": await team.jwt() };
    for (let i = 0; i < 2; i++) {
      expect((await p.fetch(new Request("http://app/"))).status).toBe(403);
      const res = await p.fetch(new Request("http://app/", { headers }));
      expect(await res.json()).toMatchObject({ aud: AUD, object: "undefined" });
    }
    // the headers of CellB's own links, sent by a client, open nothing
    const object = {
      "x-cellb-binding": "OBJ",
      "x-cellb-target": "name:a",
      "x-cellb-method": "seen",
    };
    const service = { "x-cellb-entrypoint": "", "x-cellb-service-url": "http://app/" };
    for (const forged of [
      { "x-cellb": "describe" },
      { "x-cellb": "fetch", ...object },
      { "x-cellb": "rpc", ...object },
      { "x-cellb": "service-fetch", ...service },
      { "x-cellb": "service-rpc", ...service, "x-cellb-method": "fetch" },
    ])
      for (const at of [p, ...p.shards])
        expect((await at.fetch(new Request("http://app/", { headers: forged }))).status).toBe(403);
  });
});

describe("P102 Access's JWT", () => {
  const verifier = (o: Partial<AccessTeam> = {}, now?: () => number) =>
    accessVerifier({ team: team.url, aud: AUD, ...o }, fetch, now);
  const now = () => Math.floor(Date.now() / 1000);

  it.each([
    ["of another application", () => team.jwt({ aud: ["other"] })],
    ["of another team", () => team.jwt({ iss: "https://other.cloudflareaccess.com" })],
    ["expired", () => team.jwt({ exp: now() - 1 })],
    ["with no end", () => team.jwt({ exp: undefined })],
    ["not valid yet", () => team.jwt({ nbf: now() + 3600 })],
    ["of a key the team has not", () => team.jwt({}, { kid: "k9", key: "k1" })],
    ["with no algorithm", () => team.jwt({}, { head: { alg: "none" } })],
    ["keyed with the public key", () => team.jwt({}, { head: { alg: "HS256" } })],
    [
      "changed after it was signed",
      async () => {
        const [h, , s] = (await team.jwt()).split(".");
        const [, body] = (await team.jwt({ email: "eve@example.com" })).split(".");
        return `${h}.${body}.${s}`;
      },
    ],
    ["with a signature that is not base64", async () => `${(await team.jwt()).slice(0, -3)}*!*`],
  ])("refuses one %s", async (_what, jwt) => {
    await expect(verifier().check(await jwt())).rejects.toThrow();
  });

  it("takes a new key of the team, and is not made to ask for invented ones", async () => {
    let clock = Date.now();
    const v = verifier({}, () => clock);
    await v.check(await team.jwt());
    await team.rotate("k2");
    const before = team.reads;
    const fresh = () => team.jwt({ exp: now() + 1e6 }, { kid: "k2" });
    for (let i = 0; i < 5; i++) await expect(v.check(await fresh())).rejects.toThrow();
    expect(team.reads).toBe(before);
    clock += 31_000;
    expect((await v.check(await fresh())).aud).toBe(AUD);
    expect(team.reads).toBe(before + 1);
  });

  it("holds while the team's servers are away, for a key it knows; else says so (503)", async () => {
    let clock = Date.now();
    const v = verifier({}, () => clock);
    const jwt = await team.jwt({ exp: now() + 1e6 });
    await v.check(jwt);
    const { get } = await load(project("away", CLASS_WORKER), { team: team.url, aud: AUD });
    team.down = true;
    try {
      clock += 2 * 60 * 60_000;
      expect((await v.check(jwt)).aud).toBe(AUD);
      expect((await get(jwt)).status).toBe(503);
    } finally {
      team.down = false;
    }
    expect((await get(jwt)).status).toBe(200);
  });

  it("names a team as Cloudflare does, and takes no plain http from afar", () => {
    const url = "https://acme.cloudflareaccess.com";
    for (const t of ["acme", "acme.cloudflareaccess.com", url, `${url}/`])
      expect(accessIssuer(t)).toBe(url);
    for (const t of ["", "http://acme.cloudflareaccess.com", "http://127.0.0.1.evil.com", "a b"])
      expect(() => accessIssuer(t)).toThrow("access.team");
    expect(() => verifier({ aud: [] })).toThrow("access.aud");
  });

  it("cellb serve --access-team --access-aud", () => {
    const args = (...more: string[]) => parseServeArgs([".", "--bucket", "s3://b", ...more], {});
    expect(args("--access-team", "acme", "--access-aud", "a,b").access).toEqual({
      team: "acme",
      aud: ["a", "b"],
    });
    expect(args().access).toBeUndefined();
    expect(() => args("--access-team", "acme")).toThrow("go together");
    expect(() => args("--access-team", "http://x.com", "--access-aud", "a")).toThrow("access.team");
  });
});
