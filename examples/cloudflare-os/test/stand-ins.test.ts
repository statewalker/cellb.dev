// The stand-ins on their own, without a Cloudflare OS checkout: what the backend reads from each.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createLocalJWKSet, jwtVerify } from "jose";
import { afterAll, describe, expect, it } from "vitest";
import { startAccessIssuer, startAccessProxy } from "../src/access-stub.ts";
import { cloudflareApisStub } from "../src/cloudflare-apis-stub.ts";
import { fakeModel } from "../src/fake-model.ts";
import { installOutbound } from "../src/outbound.ts";

describe("Cloudflare Access stand-in", () => {
  it("signs JWTs the backend's check accepts: its JWKS, issuer and audience", async () => {
    const issuer = await startAccessIssuer({ aud: "aud-1" });
    const certs = await issuer.handle(new URL(`${issuer.iss}/cdn-cgi/access/certs`))?.json();
    const jwt = await issuer.sign("bob@example.com");
    // As workshop-backend/src/access.ts verifies it (there with a remote JWKS at the same path).
    const { payload } = await jwtVerify(jwt, createLocalJWKSet(certs), {
      issuer: issuer.iss,
      audience: "aud-1",
    });
    expect(payload.email).toBe("bob@example.com");
    expect(issuer.handle(new URL(`${issuer.iss}/other`))).toBeNull();
  });

  it("adds cf-access-jwt-assertion for the user a request names, and keeps the Host", async () => {
    const seen: { jwt?: string; host?: string }[] = [];
    const upstream = createServer((req, res) => {
      seen.push({ jwt: req.headers["cf-access-jwt-assertion"] as string, host: req.headers.host });
      res.end("ok");
    });
    await new Promise<void>((ok) => upstream.listen(0, "127.0.0.1", ok));
    const issuer = await startAccessIssuer();
    const proxy = await startAccessProxy({
      upstream: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      issuer,
      defaultEmail: "alice@example.com",
    });
    try {
      await fetch(`${proxy.url}/x`);
      await fetch(`${proxy.url}/x`, { headers: { "x-local-access-email": "carol@example.com" } });
      const certs = await issuer.handle(new URL(`${issuer.iss}/cdn-cgi/access/certs`))?.json();
      const emails = await Promise.all(
        seen.map(
          async (s) => (await jwtVerify(String(s.jwt), createLocalJWKSet(certs))).payload.email,
        ),
      );
      expect(emails).toEqual(["alice@example.com", "carol@example.com"]);
      expect(seen[0]?.host).toBe(new URL(proxy.url).host);
    } finally {
      await proxy.close();
      upstream.close();
    }
  });
});

describe("AI Gateway and Workers AI stand-ins", () => {
  const model = fakeModel();
  afterAll(async () => (await model).close());

  const chat = (url: string) =>
    new Request(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-aig-metadata": JSON.stringify({ chat: 1 }),
      },
      body: JSON.stringify({ model: "@cf/x", messages: [{ role: "user", content: "hello" }] }),
    });

  it("answers a gateway's workers-ai route from the model, with a log id whose cost can be read", async () => {
    const apis = cloudflareApisStub({ modelUrl: (await model).url, costPerCall: 0.5 });
    const answer = await apis.handle(
      chat("https://gateway.ai.cloudflare.com/v1/acc/gw/workers-ai/v1/chat/completions"),
    );
    expect(answer?.status).toBe(200);
    const body = (await answer?.json()) as { choices: { message: { content: string } }[] };
    expect(body.choices[0]?.message.content).toBe("OK");
    const logId = answer?.headers.get("cf-aig-log-id");
    expect(apis.calls).toMatchObject([
      { account: "acc", gateway: "gw", model: "@cf/x", metadata: { chat: 1 } },
    ]);
    const log = await apis.handle(
      new Request(
        `https://api.cloudflare.com/client/v4/accounts/acc/ai-gateway/gateways/gw/logs/${logId}`,
      ),
    );
    expect(await log?.json()).toMatchObject({ success: true, result: { cost: 0.5 } });
  });

  it("answers Workers AI's REST chat route, and refuses the gateway's non-OpenAI routes", async () => {
    const apis = cloudflareApisStub({ modelUrl: (await model).url });
    const rest = await apis.handle(
      chat("https://api.cloudflare.com/client/v4/accounts/acc/ai/v1/chat/completions"),
    );
    expect(rest?.status).toBe(200);
    const anthropic = await apis.handle(
      chat("https://gateway.ai.cloudflare.com/v1/acc/gw/anthropic/v1/messages"),
    );
    expect(anthropic?.status).toBe(501);
    expect(await apis.handle(new Request("https://example.com/"))).toBeNull();
  });
});

describe("the outbound hook", () => {
  it("answers through the handlers, and refuses other hosts when offline", async () => {
    const outbound = installOutbound(
      [(r) => (new URL(r.url).hostname === "a.test" ? new Response("A") : null)],
      {
        offline: true,
      },
    );
    try {
      expect(await (await fetch("https://a.test/")).text()).toBe("A");
      expect((await fetch("https://b.test/")).status).toBe(503);
      expect(Object.fromEntries(outbound.unhandled)).toEqual({ "b.test": 1 });
    } finally {
      outbound.restore();
    }
  });
});
