// Serves a `(Request) => Response` handler on node:http, WebSocket upgrades included: the Worker's
// 101 response carries a Workers-style `webSocket`, which is accepted and spliced with the client's
// socket (`ws`). Cloudflare OS needs the upgrade: its whole API is Cap'n Web over `/api`.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { withUpgrade } from "@statewalker/cellb";
import { type WebSocket, WebSocketServer } from "ws";

type WorkersSocket = {
  accept(): void;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: string,
    listener: (event: { data?: unknown; code?: number; reason?: string }) => void,
  ): void;
};

const toRequest = (req: IncomingMessage, body?: Uint8Array): Request => {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers.set(k, v);
    else if (Array.isArray(v)) for (const x of v) headers.append(k, x);
  }
  return new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
    method: req.method,
    headers,
    body: body as BodyInit | undefined,
  });
};

const closeCode = (code: number | undefined) =>
  code && code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1000;
/**
 * A client's close code as the Worker's `WebSocket.close()` accepts it: 1000 or 3000-4999, as
 * the Web API's. A browser leaving the page closes with 1001, which it would refuse (and the
 * throw, in a `ws` event handler, would end the process).
 */
export const workerCloseCode = (code: number | undefined) =>
  code === 1000 || (code !== undefined && code >= 3000 && code <= 4999) ? code : 1000;

export async function serveNode(
  handler: (request: Request) => Promise<Response>,
  options: { port?: number; host?: string } = {},
): Promise<{ url: string; server: Server; close(): Promise<void> }> {
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      if (req.method !== "GET" && req.method !== "HEAD")
        for await (const c of req) chunks.push(c as Buffer);
      const answer = await handler(
        toRequest(req, chunks.length ? new Uint8Array(Buffer.concat(chunks)) : undefined),
      );
      const headers: Record<string, string | string[]> = {};
      answer.headers.forEach((v, k) => {
        if (k !== "content-length" && k !== "transfer-encoding" && k !== "set-cookie")
          headers[k] = v;
      });
      const cookies = answer.headers.getSetCookie?.() ?? [];
      if (cookies.length) headers["set-cookie"] = cookies;
      res.writeHead(answer.status, headers);
      if (answer.body) for await (const chunk of answer.body) res.write(chunk);
      res.end();
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
      res.end(String((error as Error)?.stack ?? error));
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", async (req, socket, head) => {
    const fail = (status: number, body: string) =>
      socket.end(
        `HTTP/1.1 ${status} Error\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
      );
    let answer: Response & { webSocket?: WorkersSocket | null };
    try {
      answer = await handler(withUpgrade(toRequest(req), "websocket"));
    } catch (error) {
      return fail(500, String((error as Error)?.message ?? error));
    }
    const worker = answer.webSocket;
    if (answer.status !== 101 || !worker) return fail(answer.status, await answer.text());
    worker.accept();
    wss.handleUpgrade(req, socket, head, (client: WebSocket) => {
      client.on("message", (data: Buffer, binary: boolean) => {
        if (process.env.DEBUG_WS) console.error(`ws -> ${data.toString().slice(0, 600)}`);
        worker.send(binary ? (new Uint8Array(data).buffer as ArrayBuffer) : data.toString());
      });
      client.on("close", (code: number, reason: Buffer) =>
        worker.close(workerCloseCode(code), reason.toString()),
      );
      worker.addEventListener("message", (event) => {
        if (process.env.DEBUG_WS) console.error(`ws <- ${String(event.data).slice(0, 600)}`);
        client.send(
          event.data instanceof ArrayBuffer ? Buffer.from(event.data) : (event.data as string),
        );
      });
      worker.addEventListener("close", (event) =>
        client.close(closeCode(event.code), event.reason),
      );
    });
  });

  await new Promise<void>((ok) =>
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", ok),
  );
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://localhost:${port}`,
    server,
    close: () =>
      new Promise<void>((ok) => {
        for (const c of wss.clients) c.terminate();
        server.close(() => ok());
        server.closeAllConnections();
      }),
  };
}
