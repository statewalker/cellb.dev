// The export check: drives a running Cloudflare OS over its real API, as smoke.ts does, through a
// gadget export that runs on Browser Run:
//   sign in, add the scripted model, open a workspace; in one chat, the agent creates a Docs
//   gadget from Cloudflare's bundled blueprint (`createGadget`), then fills it with `executeCode`
//   (the gadget's block API); the chat's changes are merged; the gadget is exported to PDF and
//   HTML. The PDF is printed by the browser engine behind the `browser` binding (headless
//   Chrome; Kitesurf cannot load gadget pages yet), from the gadget's own UI.
import { createHash } from "node:crypto";
import { newWebSocketRpcSession, type RpcStub } from "capnweb";
import WebSocket from "ws";

type Message = { type: string; message?: string; author?: { type: string } } & Record<
  string,
  unknown
>;
type Gadget = {
  getExportFormats(chatId?: number): Promise<{ id: string; mode: string; contentType: string }[]>;
  export(formatId: string, chatId?: number): Promise<ReadableStream<Uint8Array>>;
};
type Overseer = {
  newChat(prompt: string, modelId: string): Promise<number>;
  sendChatMessage(chatId: number, prompt: string, modelId: string): Promise<void>;
  waitForAgent(chatId: number): Promise<Message | null>;
  getChatHistory(chatId: number): Promise<{ messages: Message[] }>;
  mergeChanges(chatId: number): Promise<unknown>;
  getGadget(id: number): Promise<Gadget>;
};
type AuthenticatedApi = {
  addModel(profile: unknown, config: unknown): Promise<void>;
  setQuickModel(id: string | null): Promise<void>;
  setPreferredModel(id: string): Promise<void>;
  completeOnboarding(): Promise<void>;
  newWorkspace(): Promise<Overseer>;
};
type PublicApi = {
  createAccount(username: string, displayName: string, hash: Uint8Array): Promise<string | null>;
  authenticate(token: string): Promise<AuthenticatedApi>;
};

const MODEL_ID = "local-scripted";
const BINDING = "LAUNCH_PLAN";

/** The document the agent writes, as Markdown (the Docs gadget's `setMarkdown`). */
export const EXPORT_MARKDOWN = `# Launch plan: Cloudflare OS on CellB

Exported by the **Docs** gadget, printed to PDF through CellB's \`browser\` binding.

## Status

| Area | Owner | State |
| --- | --- | --- |
| Durable Objects and SQLite | Ada | done |
| Persistent stubs (gadget hooks) | Bob | done |
| Browser Run (this export) | Cy | done |

## Checklist

- [x] Run the backend offline on CellB
- [x] Create this document through the agent's \`executeCode\`
- [ ] Share it with the team

> Everything above ran on a laptop: no Cloudflare account, no network.`;

export interface ExportCheckResult {
  formats: string[];
  files: Record<string, Uint8Array>;
}

export async function runExportCheck(options: {
  baseUrl: string;
  modelUrl: string;
  formats?: string[];
  log?: (line: string) => void;
}): Promise<ExportCheckResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  const ws = new URL("/api", options.baseUrl);
  ws.protocol = ws.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(ws.toString(), { origin: new URL(options.baseUrl).origin });
  const api = newWebSocketRpcSession<PublicApi>(socket as never) as unknown as RpcStub<PublicApi>;
  try {
    const username = `export${Date.now().toString(36)}`;
    const hash = new Uint8Array(createHash("sha256").update(`export:${username}`).digest());
    const token = await api.createAccount(username, "Export Check", hash);
    if (!token) throw new Error(`could not create the account ${username}`);
    const user = (await api.authenticate(token)) as unknown as RpcStub<AuthenticatedApi>;
    await user.addModel(
      { type: "agent", id: MODEL_ID, name: "Scripted model" },
      { provider: "ollama", model: "scripted", apiUrl: options.modelUrl, apiToken: "" },
    );
    await user.setQuickModel(null);
    await user.setPreferredModel(MODEL_ID);
    await user.completeOnboarding();
    const workspace = await user.newWorkspace();

    // Turn 1: the agent creates the gadget from the bundled Docs blueprint.
    const create = { title: "Launch plan", bindingName: BINDING, blueprintId: "format.document" };
    const chatId = await workspace.newChat(`CALL createGadget ${JSON.stringify(create)}`, MODEL_ID);
    await workspace.waitForAgent(chatId);
    const created = JSON.stringify((await workspace.getChatHistory(chatId)).messages);
    const gadgetId = /\\?"gadgetId\\?":\s*\\?"?([\w-]+)/.exec(created)?.[1];
    if (!gadgetId) throw new Error(`the agent created no gadget: ${created.slice(0, 2000)}`);
    log(`gadget ${gadgetId} created from the Docs blueprint`);

    // Turn 2: the agent fills it through the gadget's block API.
    const code = `export default async function (self, env) {
  const r = await env.${BINDING}.rpc.setMarkdown({ markdown: ${JSON.stringify(EXPORT_MARKDOWN)} });
  return r.status + " " + r.ids.length + " blocks";
}`;
    await workspace.sendChatMessage(
      chatId,
      `CALL executeCode ${JSON.stringify({ code })}`,
      MODEL_ID,
    );
    await workspace.waitForAgent(chatId);
    const written = JSON.stringify((await workspace.getChatHistory(chatId)).messages);
    const blocks = /applied \d+ blocks/.exec(written)?.[0];
    if (!blocks) throw new Error(`executeCode did not fill the doc: ${written.slice(-2000)}`);
    log(`the agent wrote the document (${blocks})`);
    await workspace.mergeChanges(chatId);

    const gadget = await workspace.getGadget(Number(gadgetId));
    const offered = (await gadget.getExportFormats()).map((f) => `${f.id} (${f.mode})`);
    log(`export formats: ${offered.join(", ")}`);
    const files: Record<string, Uint8Array> = {};
    for (const id of options.formats ?? ["pdf", "html"]) {
      const stream = await gadget.export(id);
      files[id] = new Uint8Array(await new Response(stream).arrayBuffer());
      log(`exported ${id}: ${files[id].length} bytes`);
    }
    return { formats: offered, files };
  } finally {
    api[Symbol.dispose]();
  }
}
