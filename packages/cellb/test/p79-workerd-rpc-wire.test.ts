import * as $ from "capnp-es";
import { describe, expect, it } from "vitest";
import {
  type ByteStream,
  clusterAcceptor,
  connectAuthHeader,
} from "../src/workerd-peer/connect.js";
import { byteStreamInto } from "../src/workerd-peer/http.js";
import { jsRpcSessionServer } from "../src/workerd-peer/peers.js";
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

  /** An in-memory stream: what it was sent, and whether it was closed. */
  function memStream() {
    const sent: string[] = [];
    const data: ((b: Uint8Array) => void)[] = [];
    const closes: (() => void)[] = [];
    let closed = false;
    const stream: ByteStream = {
      write: (b) => sent.push(new TextDecoder().decode(b)),
      onData: (cb) => data.push(cb),
      onClose: (cb) => closes.push(cb),
      close: () => {
        if (closed) return;
        closed = true;
        for (const c of closes) c();
      },
    };
    return {
      stream,
      push: (text: string) => {
        for (const cb of data) cb(new TextEncoder().encode(text));
      },
      sent,
      closed: () => closed,
    };
  }
  const NODE = "ab".repeat(16);
  const KEY = "p79-cluster-key-".repeat(3);
  const boot = () => new PromisedCap(new Promise(() => {})) as Client;

  it("the acceptor closes a stream whose CONNECT head grows past its limit", async () => {
    const accept = clusterAcceptor({ node: NODE, key: KEY, advertise: () => "127.0.0.1:1" });
    const s = memStream();
    const done = accept(s.stream, boot);
    for (let i = 0; i < 20; i++) s.push("x".repeat(1024)); // no blank line, ever
    expect(await done).toBeUndefined();
    expect(s.closed()).toBe(true);
  });

  it("a CONNECT replayed while the first is being checked opens no second session", async () => {
    const accept = clusterAcceptor({ node: NODE, key: KEY, advertise: () => "127.0.0.1:1" });
    const head = `CONNECT cluster:1 HTTP/1.1\r\nhost: cluster:1\r\ncf-cluster-auth: ${await connectAuthHeader(KEY, NODE, "127.0.0.1:1")}\r\n\r\n`;
    const a = memStream();
    const b = memStream();
    const both = Promise.all([accept(a.stream, boot), accept(b.stream, boot)]);
    a.push(head);
    b.push(head); // the same bytes, before the first MAC check settles
    const conns = await both;
    expect(conns.filter(Boolean)).toHaveLength(1);
    expect([...a.sent, ...b.sent].filter((t) => t.startsWith("HTTP/1.1 200"))).toHaveLength(1);
    for (const c of conns) c?.close();
  });
});

describe("P79 a JS RPC session served to workerd", () => {
  it("stays open while a call is running after the caller dropped its top-level target", async () => {
    // workerd 1.20261217.1 releases `topLevel` right after pipelining its call: the session
    // settling then makes kj cancel the call ("Network connection lost").
    let finish!: () => void;
    const running = new Promise<void>((res) => {
      finish = res;
    });
    const { top, over } = jsRpcSessionServer(async () => {
      await running;
    });
    let settled = false;
    void over.then(() => {
      settled = true;
    });
    const call = top.target.call({} as never, {} as never);
    top.close();
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    finish();
    await call;
    expect(settled, "settles only once the call's return can be on the wire").toBe(false);
    await over;
    expect(settled).toBe(true);
  });

  it("settles once the top-level target is dropped with no call running", async () => {
    const { top, over } = jsRpcSessionServer(async () => {});
    top.close();
    await expect(over).resolves.toBeNull();
  });
});
