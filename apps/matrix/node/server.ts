// The Node installation: the Matrix Worker loaded by CellB (`loadProject`), its cells, D1, KV
// and R2 in `data`, behind a plain `node:http` server, so any Matrix client reaches it over HTTP.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { loadProject } from "@statewalker/cellb/node";

/** This app's folder (wrangler.jsonc, cellb/entry.ts, src/, migrations/). */
export const APP_DIR = new URL("..", import.meta.url).pathname;

export interface MatrixNodeServer {
  /** The homeserver's base URL, e.g. `http://127.0.0.1:8008`. */
  url: string;
  close(): Promise<void>;
}

export interface MatrixNodeOptions {
  /** Port to listen on (0: any free one). */
  port?: number;
  host?: string;
  /** Where the cells, D1, KV and R2 live; a temporary folder when omitted. */
  data?: string;
}

export async function startMatrixNode(opts: MatrixNodeOptions = {}): Promise<MatrixNodeServer> {
  const project = await loadProject(APP_DIR, opts.data ? { data: opts.data } : {});
  if (project.unsupported.length)
    console.warn(`matrix on cellb: unsupported: ${project.unsupported.join("; ")}`);
  const host = opts.host ?? "127.0.0.1";
  const server = createServer((req, res) => {
    handle(project.runtime.fetch.bind(project.runtime), req, res, host).catch((err) => {
      console.error(err);
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, host, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://${host}:${port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await project.close();
    },
  };
}

async function handle(
  fetch: (r: Request) => Promise<Response>,
  req: IncomingMessage,
  res: ServerResponse,
  host: string,
) {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? host}`);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers))
    if (v !== undefined) for (const one of Array.isArray(v) ? v : [v]) headers.append(k, one);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const controller = new AbortController();
  // A client that goes away (a long-poll /sync it abandoned) aborts the request.
  res.on("close", () => controller.abort());
  const response = await fetch(
    new Request(url, {
      method: req.method,
      headers,
      body: hasBody ? (Readable.toWeb(req) as ReadableStream) : undefined,
      duplex: "half",
      signal: controller.signal,
    } as RequestInit),
  );
  const out: Record<string, string | string[]> = {};
  response.headers.forEach((v, k) => {
    if (k === "set-cookie") return;
    out[k] = v;
  });
  const cookies = response.headers.getSetCookie?.() ?? [];
  if (cookies.length) out["set-cookie"] = cookies;
  res.writeHead(response.status, out);
  if (!response.body || req.method === "HEAD") return void res.end();
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
  res.end();
}
