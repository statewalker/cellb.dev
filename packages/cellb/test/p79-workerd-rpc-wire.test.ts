import * as $ from "capnp-es";
import { describe, expect, it } from "vitest";
import { byteStreamInto } from "../src/workerd-peer/http.js";
import { type Client, PromisedCap, RpcConnection } from "../src/workerd-peer/rpc.js";
import {
  ByteStream_SubstreamCallback$Client,
  ByteStream_SubstreamCallback$Server,
  ByteStream$Client,
} from "../src/workerd-peer/schema/capnp/compat/byte-stream.js";
import {
  CapDescriptor,
  Message_Which,
  Message as RpcMessage,
} from "../src/workerd-peer/schema/capnp/rpc.js";

// What CellB's RPC engine puts on the wire where kj is strict about it (statewalker/cellb.dev#269):
// found by calls bouncing between workerd and CellB objects (e2e/p11q).

/** Two connected engines; `sent` holds every message `a` wrote. */
function pair(bootstrap: Client) {
  const sent: RpcMessage[] = [];
  let b!: RpcConnection;
  const a = new RpcConnection({
    bootstrap,
    write: (bytes) => {
      sent.push(new $.Message(bytes.slice(), false).getRoot(RpcMessage));
      b.feed(bytes);
    },
  });
  b = new RpcConnection({ write: (bytes) => a.feed(bytes) });
  return { a, b, sent };
}

describe("P79 CellB's Cap'n Proto RPC as kj reads it", () => {
  it("a promise that resolves to null is resolved to a capability whose calls fail, never `none`", async () => {
    // kj aborts the connection on a Resolve carrying CapDescriptor.none (rpc.c++ handleResolve);
    // workerd's JsRpcSession resolves to a null capability, which kj writes as an export.
    let settle!: (c: Client | null) => void;
    const { b, sent } = pair(new PromisedCap(new Promise((r) => (settle = r))));
    b.bootstrap();
    await new Promise((r) => setTimeout(r, 10));
    settle(null);
    await new Promise((r) => setTimeout(r, 10));
    const resolves = sent.filter((m) => m.which() === Message_Which.RESOLVE);
    expect(resolves).toHaveLength(1);
    expect(resolves[0].resolve.cap.which()).toBe(CapDescriptor.SENDER_HOSTED);
  });

  it("a substream's end tells its callback, then lets the callback go", async () => {
    // kj's SubstreamCallbackImpl owns the path-shortened pump's source: the original stream's
    // writer finishes only once the callback is dropped (byte-stream.c++).
    const { stream, server } = byteStreamInto();
    const ended: bigint[] = [];
    let dropped = false;
    const callback = new ByteStream_SubstreamCallback$Server({
      async ended(p) {
        ended.push(p.byteCount);
      },
      async reachedLimit() {
        throw new Error("no limit here");
      },
    });
    const spy = {
      call: (c: never) => callback.call(c),
      close: () => {
        dropped = true;
        callback.close();
      },
    };
    const body = new ByteStream$Client(server as never);
    const sub = body
      .getSubstream((p) => {
        p.callback = new ByteStream_SubstreamCallback$Client(spy as never);
      })
      .getSubstream();
    await sub.write((p) => p._initBytes(3).copyBuffer(new Uint8Array([1, 2, 3]))).promise();
    await sub.end().promise();
    expect(ended).toEqual([3n]);
    expect(dropped).toBe(true);
    // The body itself stays open until its own end.
    await body.write((p) => p._initBytes(1).copyBuffer(new Uint8Array([4]))).promise();
    await body.end().promise();
    expect([...new Uint8Array(await new Response(stream).arrayBuffer())]).toEqual([1, 2, 3, 4]);
  });
});
