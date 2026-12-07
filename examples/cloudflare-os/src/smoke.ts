// The smoke check: drives a running Cloudflare OS over its real API (Cap'n Web over a WebSocket at
// /api, as the browser does) and asserts one chat turn against the scripted model:
//   sign in (password, or Cloudflare Access through the local proxy), add a model, open a new
//   workspace, start a chat whose prompt makes the model call `executeCode` (code run in a Dynamic
//   Worker through the Worker Loader), and read the reply the model gives after the tool result.
import { createHash } from "node:crypto";
import { newWebSocketRpcSession, type RpcStub } from "capnweb";
import WebSocket from "ws";

// The Workshop's API types live in its workshop-shared package; the check only needs these calls.
type Message = { type: string; message?: string; author?: { type: string; id: string } } & Record<
  string,
  unknown
>;
type Overseer = {
  newChat(prompt: string, modelId: string): Promise<number>;
  waitForAgent(chatId: number): Promise<Message | null>;
  getChatHistory(chatId: number): Promise<{ messages: Message[] }>;
};
type AuthenticatedApi = {
  addModel(profile: unknown, config: unknown): Promise<void>;
  setQuickModel(id: string | null): Promise<void>;
  setPreferredModel(id: string): Promise<void>;
  completeOnboarding(): Promise<void>;
  newWorkspace(): Promise<Overseer>;
  whoami(): Promise<{ id: string; name: string }>;
};
type PublicApi = {
  createAccount(username: string, displayName: string, hash: Uint8Array): Promise<string | null>;
  authenticate(token: string): Promise<AuthenticatedApi>;
  authenticateFromCfAccess(): Promise<AuthenticatedApi>;
};

export interface SmokeOptions {
  /** The Workshop's URL (or the Access proxy's). */
  baseUrl: string;
  /** Sign in through Cloudflare Access instead of creating a password account. */
  access?: boolean;
  /**
   * The model the account adds. Default: the "ollama" provider (OpenAI chat completions) at
   * `modelUrl`, with no key. With `gateway`, the "cloudflare" provider, which the deployment's AI
   * Gateway (CF_AI_GATEWAY) serves when one is configured, or Workers AI's REST API otherwise.
   */
  modelUrl?: string;
  provider?: "ollama" | "cloudflare";
  log?: (line: string) => void;
}

export interface SmokeResult {
  username: string;
  reply: string;
  toolOutput: string | undefined;
  history: Message[];
}

const MODEL_ID = "local-scripted";
const CODE = "export default async function () { return '6*7=' + 6 * 7; }";
export const SMOKE_PROMPT = `CALL executeCode ${JSON.stringify({ code: CODE })}`;

export async function runSmoke(options: SmokeOptions): Promise<SmokeResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  const ws = new URL("/api", options.baseUrl);
  ws.protocol = ws.protocol === "https:" ? "wss:" : "ws:";
  // Node 22 has no `using`: the session is disposed in `finally`.
  // A browser sends Origin on the upgrade, and the Workshop behind Access refuses /api without a
  // same-origin one; Node's own WebSocket sends none, so the `ws` client sets it.
  const socket = new WebSocket(ws.toString(), { origin: new URL(options.baseUrl).origin });
  const api = newWebSocketRpcSession<PublicApi>(socket as never) as unknown as RpcStub<PublicApi>;
  try {
    return await turn(api, options, log);
  } finally {
    api[Symbol.dispose]();
  }
}

async function turn(
  api: RpcStub<PublicApi>,
  options: SmokeOptions,
  log: (line: string) => void,
): Promise<SmokeResult> {
  const username = `smoke${Date.now().toString(36)}`;
  let user: RpcStub<AuthenticatedApi>;
  if (options.access) {
    user = (await api.authenticateFromCfAccess()) as unknown as RpcStub<AuthenticatedApi>;
  } else {
    const hash = new Uint8Array(createHash("sha256").update(`smoke:${username}`).digest());
    const token = await api.createAccount(username, "Smoke Test", hash);
    if (!token) throw new Error(`could not create the account ${username}`);
    user = (await api.authenticate(token)) as unknown as RpcStub<AuthenticatedApi>;
  }
  const me = await user.whoami();
  log(`signed in as ${me.name} (${me.id})`);

  const provider = options.provider ?? "ollama";
  const config =
    provider === "ollama"
      ? { provider, model: "scripted", apiUrl: options.modelUrl, apiToken: "" }
      : {
          provider,
          model: "@cf/scripted/model",
          accountId: "local-account",
          apiToken: "local-token",
        };
  await user.addModel({ type: "agent", id: MODEL_ID, name: "Scripted model" }, config);
  await user.setQuickModel(null);
  await user.setPreferredModel(MODEL_ID);
  await user.completeOnboarding();
  log(`added the scripted model (${provider})`);

  const workspace = await user.newWorkspace();
  const chatId = await workspace.newChat(SMOKE_PROMPT, MODEL_ID);
  log(`chat ${chatId} started; waiting for the agent`);
  await workspace.waitForAgent(chatId);
  const { messages } = await workspace.getChatHistory(chatId);
  const agentTexts = messages
    .filter(
      (m) => m.author?.type === "agent" && m.type === "message" && typeof m.message === "string",
    )
    .map((m) => String(m.message));
  const reply = agentTexts.at(-1) ?? "";
  const toolOutput = JSON.stringify(messages).match(/6\*7=42/)?.[0];
  log(`agent replied: ${reply}`);
  return { username, reply, toolOutput, history: messages };
}
