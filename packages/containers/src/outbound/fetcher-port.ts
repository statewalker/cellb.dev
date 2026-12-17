// A Fetcher across threads: an intercept's fetcher lives where the Durable Object runs, its
// container's engine maybe in a worker. The fetcher is served on one end of a MessageChannel and
// called through the other: requests go with their bodies as bytes, responses come back with their
// bodies as transferred ReadableStreams (they stream). WinterTC APIs only (MessageChannel and
// transferable streams: Node and browsers).

import type { OutboundFetcher, OutboundIntercept } from "@statewalker/cellb/container";
import { onMessage } from "../files/bridge.ts";

interface FetchCall {
  id: number;
  url: string;
  method: string;
  headers: [string, string][];
  body?: ArrayBuffer;
}
type FetchReply =
  | {
      id: number;
      status: number;
      statusText: string;
      headers: [string, string][];
      body: ReadableStream<Uint8Array> | null;
    }
  | { id: number; error: string };

const unref = (p: MessagePort) => (p as { unref?: () => void }).unref?.();

/** Serves `fetcher` on a new channel; returns the port to hand (transfer) to the caller. */
export function servePortFetcher(fetcher: OutboundFetcher): MessagePort {
  const { port1, port2 } = new MessageChannel();
  onMessage(port1, async (call: FetchCall) => {
    if (typeof call?.id !== "number") return;
    let reply: FetchReply;
    const transfer: Transferable[] = [];
    try {
      const res = await fetcher.fetch(
        new Request(call.url, {
          method: call.method,
          headers: call.headers,
          body: call.body,
        }),
      );
      reply = {
        id: call.id,
        status: res.status,
        statusText: res.statusText,
        headers: [...res.headers],
        body: res.body,
      };
      if (res.body) transfer.push(res.body as unknown as Transferable);
    } catch (e) {
      reply = { id: call.id, error: String((e as Error)?.message ?? e) };
    }
    port1.postMessage(reply, transfer);
  });
  // the caller's end closing ends this one: the channel never keeps a Node process alive
  unref(port1);
  return port2;
}

/** A fetcher whose calls go to the servePortFetcher() at the other end of `port`. */
export function portFetcher(port: MessagePort): OutboundFetcher & { close(): void } {
  const pending = new Map<number, { resolve(r: FetchReply): void }>();
  let next = 1;
  onMessage(port, (reply: FetchReply) => {
    const p = pending.get(reply?.id);
    if (!p) return;
    pending.delete(reply.id);
    p.resolve(reply);
  });
  unref(port);
  return {
    async fetch(request: Request) {
      const body =
        request.method === "GET" || request.method === "HEAD"
          ? undefined
          : await request.arrayBuffer();
      const id = next++;
      const reply = await new Promise<FetchReply>((resolve) => {
        pending.set(id, { resolve });
        const call: FetchCall = {
          id,
          url: request.url,
          method: request.method,
          headers: [...request.headers],
          body,
        };
        port.postMessage(call, body ? [body] : []);
      });
      if ("error" in reply) throw new Error(reply.error);
      return new Response(reply.body, {
        status: reply.status,
        statusText: reply.statusText,
        headers: reply.headers,
      });
    },
    close() {
      port.close();
      for (const p of pending.values()) p.resolve({ id: 0, error: "the fetcher's port closed" });
      pending.clear();
    },
  };
}

/** An intercept as it crosses a port: its fetcher replaced by a port (to transfer). */
export interface PortIntercept {
  kind: OutboundIntercept["kind"];
  addr: string;
  fetcher: MessagePort;
}

export function interceptToPort(rule: OutboundIntercept): PortIntercept {
  return { kind: rule.kind, addr: rule.addr, fetcher: servePortFetcher(rule.fetcher) };
}

export function interceptFromPort(rule: PortIntercept): OutboundIntercept & {
  fetcher: ReturnType<typeof portFetcher>;
} {
  return { kind: rule.kind, addr: rule.addr, fetcher: portFetcher(rule.fetcher) };
}
