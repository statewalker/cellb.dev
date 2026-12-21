import { request as httpRequest } from "node:http";
import type { Target } from "./scenarios.ts";

/**
 * A request sent as it is, over node:http: Node's `fetch` (undici) sends `Sec-Fetch-Mode: cors`
 * whatever the request says, so a navigation (`Sec-Fetch-Mode: navigate`, which the assets
 * router reads) has to go this way. Redirects are not followed.
 */
async function sendAsIs(req: Request): Promise<Response> {
  const body = req.body ? new Uint8Array(await req.arrayBuffer()) : undefined;
  return new Promise((resolve, reject) => {
    const r = httpRequest(
      req.url,
      { method: req.method, headers: Object.fromEntries(req.headers) },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers))
            for (const x of Array.isArray(v) ? v : v === undefined ? [] : [v]) headers.append(k, x);
          const status = res.statusCode ?? 500;
          const nullBody = [101, 204, 205, 304].includes(status) || req.method === "HEAD";
          resolve(
            new Response(nullBody ? null : Buffer.concat(chunks), {
              status,
              statusText: res.statusMessage,
              headers,
            }),
          );
        });
        res.on("error", reject);
      },
    );
    r.on("error", reject);
    r.end(body);
  });
}

/** A scenario target behind a real HTTP origin (celld dev, or workerd through Miniflare). */
export function httpTarget(origin: string, wsServer?: string): Target {
  return {
    origin,
    wsServer,
    fetch: (req) => (req.headers.has("sec-fetch-mode") ? sendAsIs(req) : fetch(req)),
    websocket: (url) =>
      new Promise((resolveWs, reject) => {
        const ws = new WebSocket(url);
        const queue: unknown[] = [];
        const waiters: ((v: unknown) => void)[] = [];
        ws.onmessage = (e) => (waiters.length ? waiters.shift()!(e.data) : queue.push(e.data));
        ws.onerror = () => reject(new Error("websocket error"));
        ws.onopen = () =>
          resolveWs({
            send: (m) => ws.send(m),
            next: () =>
              queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r)),
            close: () => ws.close(),
          });
      }),
  };
}
