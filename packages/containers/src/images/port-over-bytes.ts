// A MessagePort carried over a byte stream: each message is one length-prefixed MessagePack frame
// (@statewalker/webrun-msgpack), so only plain values cross (strings, numbers, booleans, null,
// arrays, plain objects, Uint8Array), never transferables. The byte stream is any webrun-streams
// Duplex: `duplexOverPort(port)` on a port that carries a socket's bytes (in Node,
// `connectSocketPort` / `listenSocketPorts` from @statewalker/vcs-utils-node), a WebSocket, a
// data channel. Web APIs only.
import { decodeMsgpack, encodeMsgpack } from "@statewalker/webrun-msgpack";
import type { Duplex } from "@statewalker/webrun-streams";

/**
 * One end of a MessageChannel whose messages cross `duplex` as MessagePack frames, and whose
 * peer's messages arrive on it. Closing the returned port ends the stream; the stream ending
 * closes the port.
 */
export function messagePortOverBytes(duplex: Duplex): MessagePort {
  const { port1, port2 } = new MessageChannel();
  const pending: unknown[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    wake?.();
    port1.close();
  };
  port1.addEventListener("message", (e: MessageEvent) => {
    pending.push(e.data);
    wake?.();
  });
  port1.addEventListener("close", end);
  async function* outgoing(): AsyncGenerator<unknown> {
    while (!ended) {
      if (!pending.length) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
        continue;
      }
      yield pending.shift();
    }
  }
  port1.start();
  void (async () => {
    try {
      for await (const message of decodeMsgpack<unknown>(duplex(encodeMsgpack(outgoing()))))
        if (!ended) port1.postMessage(message);
    } catch {
      // the stream failed: the port closes below
    } finally {
      end();
    }
  })();
  return port2;
}
