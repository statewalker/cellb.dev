import { AsyncLocalStorage } from "node:async_hooks";
import * as $ from "capnp-es";
import { afterEach, describe, expect, it } from "vitest";
import { createCellRuntime, DurableObject } from "../src/index.js";
import { nodeSqliteOpener, workerdDebugPort } from "../src/node.js";
import { createTelemetry, type ExportRequest } from "../src/telemetry/index.js";
import { withRemoteParent } from "../src/telemetry/tracer.js";
import {
  workerdPeers as peersOver,
  readUserSpanContext,
  writeUserSpanContext,
} from "../src/workerd-peer/peers.js";
import { RpcConnection } from "../src/workerd-peer/rpc.js";
import { WorkerdBootstrap_StartEvent$Params } from "../src/workerd-peer/schema/workerd/io/worker-interface.js";

// workerd 1.20261217.1 continues the caller's trace across cluster peers through
// `startEvent.userSpanContext` (SubrequestMetadata::userSpanParent): a call between a CellB node
// and a workerd node keeps one trace id (statewalker/cellb.dev#515).
const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
});

// The callee's node runs in its own async context, as another process would: nothing of the
// caller's crosses but the bytes.
const calleeContext = AsyncLocalStorage.snapshot();

const CALLER = {
  traceId: "0af7651916cd43dd8448eb211c80319c",
  spanId: "b7ad6b7169203331",
  flags: 1,
};

describe("P75b the caller's span across workerd's cluster peers", () => {
  it("startEvent carries it as workerd's SpanContext and reads it back", () => {
    const msg = new $.Message();
    const p = msg.initRoot(WorkerdBootstrap_StartEvent$Params);
    expect(readUserSpanContext(p)).toBeUndefined();
    writeUserSpanContext(p, CALLER);
    const c = p.userSpanContext;
    expect(c.traceId.high).toBe(0x0af7651916cd43ddn);
    expect(c.traceId.low).toBe(0x8448eb211c80319cn);
    expect(c.info.spanId).toBe(0xb7ad6b7169203331n);
    expect(c.traceFlags.value.set).toBe(1);
    // Through the wire's bytes.
    const back = new $.Message(msg.toArrayBuffer(), false).getRoot(
      WorkerdBootstrap_StartEvent$Params,
    );
    expect(readUserSpanContext(back)).toEqual(CALLER);
  });

  it("an object called from a peer continues the caller's trace", async () => {
    const requests: ExportRequest[] = [];
    const t = createTelemetry({ kind: "off" }, { sink: { export: (r) => requests.push(r) } });
    if (!t) throw new Error("no telemetry");
    closers.push(() => t.close());
    class Counter extends DurableObject {
      increment(by: number) {
        return by + 1;
      }
    }
    const rt = createCellRuntime({
      worker: { Counter, default: {} } as never,
      durableObjects: { COUNTER: { className: "Counter" } },
      openSql: nodeSqliteOpener(),
      scriptName: "p75b",
      telemetry: t.telemetry,
    });
    closers.push(() => rt.close());
    const ns = rt.env.COUNTER as { idFromName(n: string): { toString(): string } };
    const peers = peersOver(
      {
        node: "b",
        locate: async () => undefined,
        nodeAddress: async () => "a:1",
        advertise: async () => {},
      },
      {
        key: "p75b-cluster-key-".repeat(3),
        scriptName: "p75b",
        dial: async () => {
          let b!: RpcConnection;
          const served = new RpcConnection({
            bootstrap: workerdDebugPort(rt, { scriptName: "p75b" })(),
            write: (bytes) => b.feed(bytes),
          });
          b = new RpcConnection({
            write: (bytes) => calleeContext(() => served.feed(bytes)),
          });
          closers.push(() => served.close());
          return b;
        },
      },
    );
    closers.push(() => peers.close());
    const ep = await peers.endpoint?.("a", `Counter/${ns.idFromName("x")}`, "x");
    if (!ep) throw new Error("no endpoint");
    expect(await withRemoteParent(CALLER, () => ep.call("increment", [1]))).toBe(2);
    await t.close();
    const spans = requests.flatMap((r) => (r.signal === "traces" ? r.spans : []));
    const root = spans.find((s) => s.name === "jsrpc");
    expect(root?.traceId).toBe(CALLER.traceId);
    expect(root?.parentSpanId).toBe(CALLER.spanId);
  }, 30_000);
});
