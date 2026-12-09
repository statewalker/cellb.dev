// Cloudflare OS's backend on CellB in Node, offline: its Durable Objects, KV, R2, Worker Loader
// (gadgets and the agent's executeCode) and static assets (the frontend) run in this process. The
// scripted model, the Cloudflare Access stand-in and the AI Gateway / Workers AI stand-ins are
// started beside it.
//
//   node --experimental-async-context-frame scripts/run-cellb.ts [--access] [--gateway] [--smoke] [--port 8787]
//
//   --access   Cloudflare Access: users come through the Access proxy (the printed URL)
//   --gateway  AI Gateway: CF_AI_GATEWAY set, so the "cloudflare" provider runs through the gateway
//   --smoke    run the smoke check (one chat turn), print the result and stop
//   --export   with --browser: export a Docs gadget to PDF and HTML (src/export-check.ts) into
//              .work/cellb/exports/, then stop
//   --browser <ws-url>  Browser Run (gadget exports to PDF and PNG) on a CDP browser endpoint, e.g.
//              Kitesurf's: docker run --rm -p 127.0.0.1:9222:8787 ghcr.io/cloudflare/kitesurf, then
//              --browser ws://127.0.0.1:9222/devtools/browser (or KITESURF_ENDPOINT=…)
import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadProject } from "@statewalker/cellb/node";
import { startAccessIssuer, startAccessProxy } from "../src/access-stub.ts";
import {
  backendConfig,
  bundleBackend,
  cfosDir,
  EXAMPLE_DIR,
  prepareCheckout,
} from "../src/cfos.ts";
import { cloudflareApisStub } from "../src/cloudflare-apis-stub.ts";
import { fakeModel } from "../src/fake-model.ts";
import { installOutbound } from "../src/outbound.ts";
import { serveNode } from "../src/serve-node.ts";
import { runExportCheck } from "../src/export-check.ts";
import { runSmoke } from "../src/smoke.ts";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const port = Number(args[args.indexOf("--port") + 1] || 0) || (flag("smoke") ? 0 : 8787);
const access = flag("access");
const gateway = flag("gateway");
const browserEndpoint = flag("browser")
  ? args[args.indexOf("--browser") + 1]
  : process.env.KITESURF_ENDPOINT;

const dir = cfosDir();
const work = join(EXAMPLE_DIR, ".work", "cellb");
if (!flag("no-build")) prepareCheckout(dir, { access });

// The stand-ins. The issuer needs no port of its own: the backend's JWKS fetch is answered by the
// outbound hook, as are the hard-coded Cloudflare API hosts.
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

// The Workshop listens first, so that PUBLIC_BASE_URL can name the URL users open.
let handler: (request: Request) => Promise<Response> = async () =>
  new Response("starting", { status: 503 });
const workshop = await serveNode((request) => handler(request), { port: access ? 0 : port });
const proxy = access
  ? await startAccessProxy({
      upstream: workshop.url,
      issuer,
      defaultEmail: "alice@example.com",
      port: flag("smoke") ? 0 : port,
    })
  : undefined;
const publicUrl = proxy?.url ?? workshop.url;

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
const config = backendConfig(dir, { publicBaseUrl: publicUrl, vars });

// Wrangler bundles; CellB runs the bundle. The project folder is a wrangler.json beside it.
const bundle = bundleBackend(dir, config, join(work, "bundle"));
const project = join(work, "project");
rmSync(project, { recursive: true, force: true });
mkdirSync(project, { recursive: true });
for (const file of readdirSync(bundle)) {
  if (!file.endsWith(".map") && file !== "README.md")
    copyFileSync(join(bundle, file), join(project, file));
}
const {
  build: _build,
  observability: _o,
  upload_source_maps: _u,
  minify: _m,
  ...runConfig
} = config;
writeFileSync(
  join(project, "wrangler.json"),
  JSON.stringify({ ...runConfig, main: "server.js" }, null, 2),
);

const data = join(work, "data");
if (flag("fresh") || flag("smoke") || flag("export")) rmSync(data, { recursive: true, force: true });
mkdirSync(data, { recursive: true });
const loaded = await loadProject(project, {
  data,
  ai: { baseUrl: model.url, models: { "*": "scripted" } },
  // Without an engine, CellB reports the binding and Cloudflare OS turns gadget exports off.
  browser: browserEndpoint ? { endpoint: browserEndpoint } : undefined,
});
handler = (request) => loaded.fetch(request);
console.log(`CellB: unsupported configuration: ${loaded.unsupported.join("; ") || "none"}`);
console.log(
  `Cloudflare OS on CellB at ${publicUrl}${access ? ` (Access proxy; backend ${workshop.url})` : ""}`,
);
console.log(`scripted model at ${model.url}`);

const stop = async () => {
  await proxy?.close();
  await workshop.close();
  await loaded.close();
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
if (flag("export")) {
  let ok = false;
  try {
    if (!browserEndpoint) throw new Error("--export needs --browser <ws-url> (or KITESURF_ENDPOINT)");
    const formats = flag("formats") ? args[args.indexOf("--formats") + 1].split(",") : undefined;
    const { files } = await runExportCheck({ baseUrl: publicUrl, modelUrl: model.url, formats });
    const out = join(work, "exports");
    mkdirSync(out, { recursive: true });
    for (const [id, bytes] of Object.entries(files)) {
      writeFileSync(join(out, `launch-plan.${id}`), bytes);
      console.log(`wrote ${join(out, `launch-plan.${id}`)}`);
    }
    ok = !files.pdf || new TextDecoder().decode(files.pdf.slice(0, 5)) === "%PDF-";
  } catch (error) {
    console.error(error);
  }
  console.log(ok ? "EXPORT OK" : "EXPORT FAILED");
  await stop();
  process.exit(ok ? 0 : 1);
}
process.on("SIGINT", () => void stop().then(() => process.exit(130)));
