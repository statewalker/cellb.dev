// Local stand-ins for the Cloudflare HTTP APIs Cloudflare OS calls by hard-coded host, served from
// a fake OpenAI-compatible model:
//
//   AI Gateway         https://gateway.ai.cloudflare.com/v1/{account}/{gateway}/{route}/...
//                      routes: workers-ai/v1, compat, openai, anthropic, google-ai-studio/v1beta
//                      (only the OpenAI-format routes, workers-ai and compat, reach the fake model;
//                      the others answer 501 here). Each answer carries `cf-aig-log-id`.
//   AI Gateway logs    https://api.cloudflare.com/client/v4/accounts/{account}/ai-gateway/gateways/
//                      {gateway}/logs/{id}: the cost the backend reads after a gateway call
//   Workers AI (REST)  https://api.cloudflare.com/client/v4/accounts/{account}/ai/v1/... (the
//                      "cloudflare" provider without a gateway; what Cloudflare OS's own tests use)
//
// The hosts are fixed in the backend's code (ai-models.ts, ai-gateway.ts), so these answer through
// an outbound `fetch` hook (outbound.ts), not through a variable. Every call is recorded.
import { randomUUID } from "node:crypto";

export interface GatewayCall {
  logId: string;
  account: string;
  gateway: string | null;
  route: string;
  model?: string;
  /** The cf-aig-metadata header the backend attached (user, chat, …), parsed. */
  metadata?: unknown;
  authorization?: string | null;
}

export interface CloudflareApisStub {
  calls: GatewayCall[];
  /** Answers a request for one of the hosts above; null for anything else. */
  handle(request: Request): Promise<Response | null>;
}

const GATEWAY = /^\/v1\/([^/]+)\/([^/]+)\/(.+)$/;
const LOGS = /^\/client\/v4\/accounts\/([^/]+)\/ai-gateway\/gateways\/([^/]+)\/logs\/([^/]+)$/;
const WORKERS_AI = /^\/client\/v4\/accounts\/([^/]+)\/ai\/(v1\/.+)$/;
const OPENAI_FORMAT_ROUTES = [/^workers-ai\/v1\//, /^compat\//];

/** `modelUrl`: the fake model's OpenAI base URL (ends in /v1). */
export function cloudflareApisStub(options: {
  modelUrl: string;
  costPerCall?: number;
}): CloudflareApisStub {
  const calls: GatewayCall[] = [];
  const cost = options.costPerCall ?? 0.0001;

  const toModel = async (request: Request, rest: string, call: GatewayCall): Promise<Response> => {
    const body = await request.text();
    try {
      call.model = (JSON.parse(body) as { model?: string }).model;
    } catch {}
    calls.push(call);
    const path = rest.replace(/^(workers-ai\/)?v1\//, "").replace(/^compat\//, "");
    const answer = await fetch(`${options.modelUrl}/${path}`, {
      method: request.method,
      headers: { "content-type": "application/json" },
      body: request.method === "GET" ? undefined : body,
    });
    const headers = new Headers(answer.headers);
    headers.set("cf-aig-log-id", call.logId);
    if (call.model) headers.set("cf-aig-routed-model", call.model);
    return new Response(answer.body, { status: answer.status, headers });
  };

  return {
    calls,
    async handle(request) {
      const url = new URL(request.url);
      if (url.hostname === "gateway.ai.cloudflare.com") {
        const m = GATEWAY.exec(url.pathname);
        if (!m) return new Response("unknown gateway path", { status: 404 });
        const [, account, gateway, route] = m as unknown as [string, string, string, string];
        if (!OPENAI_FORMAT_ROUTES.some((r) => r.test(route))) {
          return Response.json(
            { error: `the local gateway serves only OpenAI-format routes, not ${route}` },
            { status: 501 },
          );
        }
        let metadata: unknown;
        try {
          metadata = JSON.parse(request.headers.get("cf-aig-metadata") ?? "null");
        } catch {}
        return toModel(request, route, {
          logId: randomUUID(),
          account,
          gateway,
          route,
          metadata,
          authorization: request.headers.get("cf-aig-authorization"),
        });
      }
      if (url.hostname === "api.cloudflare.com") {
        const log = LOGS.exec(url.pathname);
        if (log) {
          const found = calls.find((c) => c.logId === log[3]);
          return found
            ? Response.json({
                success: true,
                errors: [],
                messages: [],
                result: {
                  id: found.logId,
                  cost,
                  model: found.model,
                  provider: found.route.split("/")[0],
                },
              })
            : Response.json(
                { success: false, errors: [{ message: "log not found" }] },
                { status: 404 },
              );
        }
        const ai = WORKERS_AI.exec(url.pathname);
        if (ai) {
          return toModel(request, String(ai[2]), {
            logId: randomUUID(),
            account: String(ai[1]),
            gateway: null,
            route: `workers-ai/${ai[2]}`,
            authorization: request.headers.get("authorization"),
          });
        }
      }
      return null;
    },
  };
}
