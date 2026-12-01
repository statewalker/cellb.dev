/**
 * The cell's end of a WebSocket that crosses to another node (celld's peer tunnel, workerd's
 * cluster port): platform-neutral, so a browser node uses it too.
 */
import { createWebSocketClass } from "./client.js";
import { type CfWebSocket, takeClientPort } from "./server.js";

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * The subprotocols a `Sec-WebSocket-Protocol` header offers, as a client may ask for them: the
 * valid tokens, each once (case-insensitively), in the offered order. A header a client sent
 * through celld is not trusted to be well formed, and the client class refuses a malformed list.
 */
export function offeredProtocols(header: string | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of (header ?? "").split(",")) {
    const p = raw.trim();
    if (!TOKEN.test(p) || seen.has(p.toLowerCase())) continue;
    seen.add(p.toLowerCase());
    out.push(p);
  }
  return out;
}

/**
 * The cell's side of a tunneled WebSocket: a client socket on the port of the 101's
 * WebSocketPair end. It asks for the subprotocols the far client offered (`offered`, the
 * `Sec-WebSocket-Protocol` header): a client refuses a subprotocol it did not ask for, and the
 * cell picks one of those. Should the socket not be made, the port is closed, and the cell's
 * end with it.
 */
export function cellSocket(
  res: Response & { webSocket: CfWebSocket },
  offered: string | undefined,
): WebSocket {
  const port = takeClientPort(res.webSocket);
  try {
    const WS = createWebSocketClass(async () => ({
      port,
      protocol: res.headers.get("Sec-WebSocket-Protocol") ?? undefined,
    }));
    const cell = new WS("ws://cell/", offeredProtocols(offered)) as WebSocket;
    cell.binaryType = "arraybuffer";
    return cell;
  } catch (error) {
    port.close();
    throw error;
  }
}
