// Cloudflare OS's backend on workerd, offline, through wrangler's createTestHarness (Miniflare):
// the same runner Cloudflare OS's own integration tests use. Unlike `wrangler dev`, the harness
// sends Worker subrequests back through this Node process, so the outbound hook (outbound.ts) can
// answer the hosts the backend hard-codes: AI Gateway, the Cloudflare API, the Access JWKS.
//
//   node scripts/run-workerd.ts [--access] [--gateway] [--smoke] [--no-build]
//
// The flags are run-cellb.ts's. For plain local use, Cloudflare OS's own `pnpm run-local` (wrangler
// dev) is simpler: scripts/smoke-wrangler-dev.ts checks it, Access included.

import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { startAccessIssuer, startAccessProxy } from "../src/access-stub.ts";
import { backendConfig, cfosDir, EXAMPLE_DIR, prepareCheckout } from "../src/cfos.ts";
import { cloudflareApisStub } from "../src/cloudflare-apis-stub.ts";
import { fakeModel } from "../src/fake-model.ts";
import { installOutbound } from "../src/outbound.ts";
import { runSmoke } from "../src/smoke.ts";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const access = flag("access");
const gateway = flag("gateway");

const dir = cfosDir();
if (!flag("no-build")) prepareCheckout(dir, { access });
// Cloudflare OS's own Wrangler, so the harness runs the workerd its lockfile pins.
// Typed here for the calls used: the example does not depend on wrangler itself.
type TestHarness = { listen(): Promise<{ url: URL }>; dispose?(): Promise<void> };
const { createTestHarness } = createRequire(join(dir, "package.json"))("wrangler") as {
  createTestHarness(options: { root: string; workers: { config: unknown }[] }): TestHarness;
};

const model = await fakeModel();
const issuer = await startAccessIssuer();
const apis = cloudflareApisStub({ modelUrl: model.url });
const outbound = installOutbound(
  [
    (request) =>
      new URL(request.url).origin === issuer.iss ? issuer.handle(new URL(request.url)) : null,
    apis.handle,
  ],
  { offline: true },
);

const vars: Record<string, unknown> = {};
if (access) Object.assign(vars, { CF_ACCESS_ISS: issuer.iss, CF_ACCESS_AUD: issuer.aud });
if (gateway) {
  Object.assign(vars, {
    CF_AI_GATEWAY: "local-gateway",
    CF_AI_GATEWAY_ACCOUNT_ID: "local-account",
    CF_AI_GATEWAY_API_TOKEN: "local-gateway-token",
    CF_AI_GATEWAY_PROVIDERS: "cloudflare",
  });
}
// PUBLIC_BASE_URL is only known once the harness listens; it matters for OAuth redirects and share
// links, which the smoke check does not use.
const config = backendConfig(dir, { publicBaseUrl: "http://localhost", vars });
delete config.assets; // the harness serves the API; open the frontend through `pnpm run-local`
const root = join(EXAMPLE_DIR, ".work", "workerd");
mkdirSync(root, { recursive: true });
const harness = createTestHarness({ root, workers: [{ config }] });
const { url } = await harness.listen();
const proxy = access
  ? await startAccessProxy({ upstream: url.toString(), issuer, defaultEmail: "alice@example.com" })
  : undefined;
const publicUrl = proxy?.url ?? url.toString();
console.log(`Cloudflare OS on workerd (wrangler test harness) at ${publicUrl}`);

const stop = async () => {
  await proxy?.close();
  await harness.dispose?.();
  await model.close();
  outbound.restore();
};

if (flag("smoke")) {
  let ok = false;
  try {
    const result = await runSmoke({
      baseUrl: publicUrl,
      access,
      modelUrl: model.url,
      provider: gateway ? "cloudflare" : "ollama",
    });
    ok = result.reply.includes("6*7=42");
    console.log(`model requests: ${model.requests.length}; gateway calls: ${apis.calls.length}`);
    if (gateway)
      console.log(
        JSON.stringify(
          apis.calls.map(({ route, gateway: g, model: m }) => ({ route, gateway: g, model: m })),
        ),
      );
    if (!ok) console.log(JSON.stringify(result.history, null, 2).slice(0, 4000));
  } catch (error) {
    console.error(error);
  }
  console.log(
    `hosts without a stand-in: ${JSON.stringify(Object.fromEntries(outbound.unhandled))}`,
  );
  console.log(ok ? "SMOKE OK" : "SMOKE FAILED");
  await stop();
  process.exit(ok ? 0 : 1);
}
process.on("SIGINT", () => void stop().then(() => process.exit(130)));
