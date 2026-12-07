// The smoke check against a Cloudflare OS that `pnpm run-local` (wrangler dev, workerd) already
// serves: starts the scripted model on loopback and runs one chat turn against it.
//
//   node scripts/smoke-wrangler-dev.ts [--access] [workshop URL, default http://localhost:8787]
//
// With --access it also starts the Cloudflare Access stand-in: the issuer on 127.0.0.1:8790 and the
// proxy on localhost:8788, and signs in through Access. The Workshop must then have been started
// with these two lines in packages/workshop-backend/.dev.vars of the Cloudflare OS checkout
// (run-dev-server.ts passes no CF_ACCESS_* variable itself, and wrangler reads that file):
//   CF_ACCESS_ISS=http://127.0.0.1:8790
//   CF_ACCESS_AUD=local-cloudflare-os
import { startAccessIssuer, startAccessProxy } from "../src/access-stub.ts";
import { fakeModel } from "../src/fake-model.ts";
import { runSmoke } from "../src/smoke.ts";

const access = process.argv.includes("--access");
const workshop = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "http://localhost:8787";
const model = await fakeModel();
console.log(`scripted model at ${model.url}`);
const issuer = access ? await startAccessIssuer({ listen: true, port: 8790 }) : undefined;
const proxy = issuer
  ? await startAccessProxy({
      upstream: workshop,
      issuer,
      defaultEmail: "alice@example.com",
      port: 8788,
    })
  : undefined;
if (proxy) console.log(`Access proxy at ${proxy.url} (issuer ${issuer?.iss})`);
try {
  const result = await runSmoke({ baseUrl: proxy?.url ?? workshop, access, modelUrl: model.url });
  console.log(`model requests: ${model.requests.length}`);
  const ok = result.reply.includes("6*7=42");
  console.log(ok ? "SMOKE OK" : "SMOKE FAILED");
  if (!ok) console.log(JSON.stringify(result.history, null, 2).slice(0, 4000));
  process.exitCode = ok ? 0 : 1;
} finally {
  await model.close();
  await proxy?.close();
  await issuer?.close();
}
