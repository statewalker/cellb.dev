// The calls both suites make (Node: lunora-on-cellb.test.ts; Chromium: browser/app-worker.ts),
// against a cellb project that hosts Lunora's todo-app.
import { createWebSocketClass } from "@statewalker/cellb";
import { LunoraClient } from "lunorash/client";
import { api } from "../lunora/_generated/api.js";

export const ORIGIN = "http://todo.test";

export type Todo = { _id: string; text: string; done: boolean; createdAt: number };

/** What both cellb loaders return, as far as these calls use it. */
export interface Project {
  fetch(request: Request): Promise<Response>;
  runtime: {
    connectWebSocket(
      url: string,
      protocols?: string[],
    ): ReturnType<Parameters<typeof createWebSocketClass>[0]>;
  };
}

/** One call over Lunora's wire: `POST /_lunora/rpc` (Lunora's protocol/README.md, §4). */
export async function rpc<T>(
  project: Project,
  functionPath: string,
  args: unknown = {},
): Promise<T> {
  const res = await project.fetch(
    new Request(`${ORIGIN}/_lunora/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ functionPath, args }),
    }),
  );
  const body = (await res.json()) as { result?: T; error?: unknown };
  if (!res.ok) throw new Error(`${functionPath}: ${res.status} ${JSON.stringify(body)}`);
  return body.result as T;
}

/** Lunora's own client, its HTTP and its WebSocket both carried by the cellb runtime. */
export function client(project: Project, sockets: string[] = []): LunoraClient {
  const WS = createWebSocketClass((url, protocols) => {
    sockets.push(new URL(url).pathname);
    return project.runtime.connectWebSocket(url, protocols);
  });
  return new LunoraClient({
    url: ORIGIN,
    fetch: (input, init) => project.fetch(new Request(input, init)),
    WebSocket: WS as unknown as typeof WebSocket,
    persistence: false,
    queryCache: false,
    crossTabSync: false,
  });
}

/**
 * A reader subscribes to `todos:list` on `/_lunora/ws`; a writer adds `text` with Lunora's client.
 * Returns every list the reader saw, the paths of the reader's sockets and its connection status.
 */
export async function liveUpdate(project: Project, text: string) {
  const writer = client(project);
  const sockets: string[] = [];
  const reader = client(project, sockets);
  try {
    const seen: string[][] = [];
    let wake = () => {};
    const unsubscribe = reader.subscribe(api.todos.list, {}, (todos) => {
      seen.push((todos as Todo[]).map((t) => t.text));
      wake();
    });
    const until = (pred: () => boolean) =>
      new Promise<void>((resolve) => {
        wake = () => pred() && resolve();
        wake();
      });
    await until(() => seen.length > 0);
    await writer.mutation(api.todos.add, { text });
    await until(() => seen.at(-1)?.[0] === text);
    const status = reader.connectionStatus();
    unsubscribe();
    return { seen, sockets, status };
  } finally {
    writer.close();
    reader.close();
  }
}
