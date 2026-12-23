// The checks both suites make (Node: camelrun-on-cellb.test.ts, Chromium: ../browser/app-worker.ts),
// through CamelRun's HTTP API and with CamelRun's scripted `mock/default` model, which calls the
// tools a prompt names: `[CALL:<tool> <JSON arguments>]`.
import Anthropic from "@anthropic-ai/sdk";
import { withUpgrade } from "@statewalker/cellb";

export interface App {
  fetch(request: Request): Promise<Response>;
}
type Run = { id: string; status: string; text: string; error?: unknown };
type WorkersSocket = WebSocket & { accept(): void };

const ORIGIN = "http://camelrun.local";
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * What cellb does not run of CamelRun's configuration, but for `enhanced_error_serialization`:
 * cellb 0.30.0 reports that flag, and later versions run it.
 */
export const notRun = (unsupported: string[]) =>
  unsupported.filter((entry) => !entry.includes("enhanced_error_serialization"));

/** A tool that runs on the caller's side, as `defineTool` of CamelRun's SDK declares it. */
export const CALLER_TOOL = {
  name: "caller_name",
  description: "Names the caller",
  parameters: { type: "object", properties: {} },
};

/** One tenant's client. */
export class Camel {
  readonly app: App;
  readonly apiKey: string;
  constructor(app: App, apiKey: string) {
    this.app = app;
    this.apiKey = apiKey;
  }

  /** Creates a tenant with the server's admin key, as its operator does. */
  static async signUp(app: App, adminKey: string, name: string): Promise<Camel> {
    const res = await app.fetch(
      new Request(`${ORIGIN}/v2/tenants`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-admin-key": adminKey },
        body: JSON.stringify({ name, initialCreditsUsd: 5 }),
      }),
    );
    if (!res.ok) throw new Error(`POST /v2/tenants: ${res.status} ${await res.text()}`);
    return new Camel(app, ((await res.json()) as { apiKey: string }).apiKey);
  }

  raw(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
    return this.app.fetch(
      new Request(ORIGIN + path, {
        method,
        signal,
        headers: { authorization: `Bearer ${this.apiKey}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  }

  async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.raw(method, path, body);
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
    return JSON.parse(text) as T;
  }

  agent(
    key: string,
    config: { model?: string; builtins?: string[]; repoId?: string; tools?: unknown[] } = {},
  ) {
    return this.json("PUT", `/v2/agents/${key}`, {
      model: "mock/default",
      builtins: [],
      ...config,
    });
  }

  /** Runs a prompt to its end and gives the agent's answer. */
  async ask(key: string, prompt: string): Promise<string> {
    let run = await this.json<Run>("POST", `/v2/agents/${key}/runs`, { prompt, wait: true });
    for (let i = 0; i < 100 && /queued|running|pending/.test(run.status); i++) {
      await sleep(200);
      run = await this.json<Run>("GET", `/v2/agents/${key}/runs/${run.id}`);
    }
    if (run.status !== "completed") throw new Error(`run ${run.status}: ${JSON.stringify(run)}`);
    return run.text;
  }

  history(key: string): Promise<string> {
    return this.json("GET", `/v2/agents/${key}/runs`).then((runs) => JSON.stringify(runs));
  }
}

/** What each check answered. */
export interface Answers {
  echo: string;
  events: boolean;
  code: string;
  file: string;
  together: string[];
  callerTool: string;
  scheduled: boolean;
  anthropic: string;
  /** The ids of the keys CamelRun publishes to check its tools' identity. */
  signingKeys: string[];
}

export async function scenario(camel: Camel): Promise<Answers> {
  // An agent (a Durable Object) answers, and its events stream (SSE) replays the run.
  await camel.agent("chat");
  const echo = await camel.ask("chat", "hello cellb");
  const events = await streamShows(camel, "/v2/agents/chat/events?after=0", "hello cellb");

  // Code mode: the model's JavaScript runs in CamelRun's QuickJS (WebAssembly) sandbox.
  await camel.agent("coder", { builtins: ["codemode"] });
  const code = await camel.ask(
    "coder",
    '[CALL:codemode {"code":"return [1,2,3].map((x) => x * 14)[2]"}]',
  );

  // The file tools, on a versioned repository in Durable Objects and R2.
  const { repoId } = await camel.json<{ repoId: string }>("POST", "/v2/repos", { name: "notes" });
  await camel.agent("writer", { builtins: ["files"], repoId });
  await camel.ask("writer", '[CALL:write {"path":"a.txt","content":"kept in a repository"}]');
  const file = await camel.ask("writer", '[CALL:read {"path":"a.txt"}]');

  // Agents at the same time, each with its own answer.
  const together = await Promise.all(
    ["a", "b", "c", "d"].map(async (name) => {
      await camel.agent(`agent-${name}`);
      return camel.ask(`agent-${name}`, `question-${name}`);
    }),
  );

  // An alarm runs a scheduled prompt.
  await camel.json("POST", "/v2/agents/chat/schedules", {
    runAt: new Date(Date.now() + 1000).toISOString(),
    prompt: "scheduled hello",
  });
  let scheduled = false;
  for (let i = 0; i < 40 && !scheduled; i++) {
    await sleep(250);
    scheduled = (await camel.history("chat")).includes("scheduled hello");
  }

  return {
    echo,
    events,
    code,
    file,
    together,
    callerTool: await callerTool(camel),
    scheduled,
    anthropic: await anthropicSession(camel),
    signingKeys: (
      await camel.json<{ keys: { kid: string }[] }>("GET", "/v2/.well-known/jwks.json")
    ).keys.map((key) => key.kid),
  };
}

/** Reads a stream until it holds `text` (false when it ends without). */
async function streamShows(camel: Camel, path: string, text: string): Promise<boolean> {
  const abort = new AbortController();
  const res = await camel.raw("GET", path, undefined, abort.signal);
  if (!res.ok || !res.body) throw new Error(`GET ${path}: ${res.status}`);
  let seen = "";
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  while (!seen.includes(text)) {
    const { done, value } = await reader.read();
    if (done) return false;
    seen += value;
  }
  abort.abort();
  await reader.cancel().catch(() => {});
  return true;
}

/** What a caller's local tools need of a WebSocket (a Worker's, or a client's). */
type ToolSocket = Pick<WebSocket, "send" | "addEventListener">;

/**
 * Serves the tool `caller_name` over the agent's WebSocket, as CamelRun's SDK serves a caller's
 * local tools. Resolves once CamelRun knows of it.
 */
export function serveCallerTool(socket: ToolSocket, answer: string): Promise<void> {
  return new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error("the tools were not registered in 10 s")), 10_000);
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.type === "tool_call")
        socket.send(
          JSON.stringify({
            type: "tool_result",
            callId: message.callId,
            result: answer,
            error: null,
          }),
        );
      else if (/^(registered|tools_registered|ack|ready)$/.test(message.type)) resolve();
    });
    socket.send(JSON.stringify({ type: "register_tools", tools: ["caller_name"] }));
  });
}

/** An agent whose tool runs here, on the caller's side of a WebSocket; its run's answer. */
async function callerTool(camel: Camel): Promise<string> {
  await camel.agent("caller", { tools: [CALLER_TOOL] });
  const url = `${ORIGIN}/v2/agents/caller/ws?token=${encodeURIComponent(camel.apiKey)}`;
  const res = await camel.app.fetch(withUpgrade(new Request(url), "websocket"));
  const socket = (res as unknown as { webSocket: WorkersSocket | null }).webSocket;
  if (res.status !== 101 || !socket) throw new Error(`the agent's WebSocket: ${res.status}`);
  socket.accept();
  try {
    await serveCallerTool(socket, "answered by the caller");
    return await camel.ask("caller", "[CALL:caller_name {}]");
  } finally {
    socket.close(1000);
  }
}

/** Anthropic's own SDK on CamelRun's `/anthropic` (Managed Agents): one message, one answer. */
async function anthropicSession(camel: Camel): Promise<string> {
  const client = new Anthropic({
    baseURL: `${ORIGIN}/anthropic`,
    apiKey: camel.apiKey,
    fetch: (input, init) => camel.app.fetch(new Request(input as RequestInfo, init as RequestInit)),
    maxRetries: 0,
    dangerouslyAllowBrowser: true,
  });
  const environment = await client.beta.environments.create({
    name: "default",
    config: { type: "cloud", networking: { type: "unrestricted" } },
  });
  // CamelRun's scripted model, not one of Anthropic's.
  const agent = await client.beta.agents.create({ name: "sdk", model: "mock/echo" });
  const session = await client.beta.sessions.create({
    agent: agent.id,
    environment_id: environment.id,
  });
  const stream = await client.beta.sessions.events.stream(session.id);
  await client.beta.sessions.events.send(session.id, {
    events: [{ type: "user.message", content: [{ type: "text", text: "hello from the SDK" }] }],
  });
  let answer = "";
  for await (const event of stream) {
    if (event.type === "agent.message") answer = JSON.stringify(event.content);
    if (event.type === "session.status_idle") break;
  }
  stream.controller.abort();
  return answer;
}
