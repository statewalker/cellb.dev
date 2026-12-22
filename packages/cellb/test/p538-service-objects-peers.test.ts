import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { afterEach, describe, expect, it } from "vitest";
import { workerdActorIdFromName } from "../src/bucket/workerd-format.js";
import { memoryObjectStore, type ObjectStore, workerdBucket } from "../src/index.js";
import {
  loadNodeProject,
  nodeSqliteOpener,
  startWorkerdClusterPort,
  workerdDebugPort,
  workerdPeers,
} from "../src/node.js";
import { deserialize, serialize } from "../src/v8/serialize.js";
import { workerdPeers as peersOver } from "../src/workerd-peer/peers.js";
import { RpcConnection, RpcError } from "../src/workerd-peer/rpc.js";
import {
  WorkerdDebugPort$Client,
  WorkerdDebugPort$Server,
} from "../src/workerd-peer/schema/workerd/io/worker-interface.js";

// The objects of a project's bundled services between the nodes of a workerd cluster, as
// workerd v1.20261217.1 names them (cli/project.rs): KV's namespaces are class `KVNamespace` of
// the Worker `<script>-kv`, Queues' shards class `QueueShard` of `<script>-queues`, D1's
// databases class `D1Database` of `<script>-d1`, each its uniqueKey; a node's cluster port finds
// such a class in that Worker (config.rs `resolve_peer_actor`). A CellB node names them so when it
// calls another node, and answers them so. e2e/p11s runs it against a real workerd node.
// statewalker/cellb.dev#538.

const SCRIPT = "p538";
const dir = mkdtempSync(join(tmpdir(), "p538-"));
writeFileSync(
  join(dir, "index.js"),
  `export default {
    async fetch(request, env) {
      const url = new URL(request.url);
      const key = url.searchParams.get("key");
      if (url.pathname === "/put") {
        await env.KV.put(key, url.searchParams.get("value"));
        return new Response("ok");
      }
      if (url.pathname === "/send") {
        await env.Q.send(url.searchParams.get("m"));
        return new Response("sent");
      }
      if (url.pathname === "/sql") {
        const r = await env.DB.prepare(url.searchParams.get("q")).all();
        return Response.json(r.results);
      }
      return Response.json(await env.KV.get(key));
    },
  };`,
);
writeFileSync(
  join(dir, "wrangler.json"),
  JSON.stringify({
    name: SCRIPT,
    main: "index.js",
    compatibility_date: "2026-10-01",
    kv_namespaces: [{ binding: "KV", id: "kv-1" }],
    queues: { producers: [{ binding: "Q", queue: "jobs" }] },
    d1_databases: [{ binding: "DB", database_name: "db", database_id: "db-1" }],
  }),
);
const KEY = "p538-cluster-key-".repeat(3);
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0).reverse()) await s();
});

async function node(store: ObjectStore) {
  const bucket = workerdBucket(store, { scriptName: SCRIPT });
  const peers = workerdPeers(bucket, { key: KEY, scriptName: SCRIPT });
  const { runtime } = await loadNodeProject(dir, {
    openSql: nodeSqliteOpener(mkdtempSync(join(tmpdir(), "p538-db-")), { pageCapture: true }),
    files: new MemFilesApi(),
    storage: bucket,
    peers,
  });
  const port = await startWorkerdClusterPort(runtime, bucket, { key: KEY, scriptName: SCRIPT });
  stops.push(async () => {
    await runtime.close();
    await port.close();
    peers.close();
    await bucket.close();
  });
  const get = async (path: string) => {
    const r = await runtime.fetch(new Request(`http://cellb${path}`));
    const text = await r.text();
    if (!r.ok) throw new Error(`${path}: ${r.status} ${text}`);
    return text;
  };
  return { runtime, get };
}

/** The debug port `runtime` serves its objects to peers with, over an in-process session. */
function debugPortOf(runtime: Awaited<ReturnType<typeof node>>["runtime"]) {
  let b!: RpcConnection;
  const served = new RpcConnection({
    bootstrap: workerdDebugPort(runtime, { scriptName: SCRIPT })(),
    write: (bytes) => b.feed(bytes),
  });
  b = new RpcConnection({ write: (bytes) => served.feed(bytes) });
  stops.push(async () => {
    served.close();
    b.close();
  });
  return new WorkerdDebugPort$Client(b.bootstrap() as never);
}

/** A call of `method` on the object a peer names as class `className` of Worker `service`. */
async function callActor(
  port: WorkerdDebugPort$Client,
  o: { service: string; className: string; actorId: string; name?: string },
  method: string,
  args: unknown[],
) {
  const session = port
    .getActor((p) => {
      p.service = o.service;
      p.entrypoint = o.className;
      p.actorId = o.actorId;
      if (o.name !== undefined) p.actorName = o.name;
    })
    .getActor()
    .startEvent(() => {})
    .getDispatcher()
    .jsRpcSession();
  const r = await session
    .getTopLevel()
    .call((p) => {
      p.methodName = method;
      const bytes = serialize(args);
      p._initOperation()._initCallWithArgs()._initV8Serialized(bytes.length).copyBuffer(bytes);
    })
    .promise();
  const v = r.result.v8Serialized.toUint8Array();
  return v.length ? deserialize(v) : undefined;
}

describe("P538 a project's service objects between cluster nodes, as workerd names them", () => {
  it("a node answers a KV namespace as class KVNamespace of `<script>-kv`", async () => {
    const a = await node(memoryObjectStore());
    await a.get("/put?key=k&value=v1");
    const port = debugPortOf(a.runtime);
    const actorId = await workerdActorIdFromName("KVNamespace", "kv-1");
    const got = (await callActor(
      port,
      { service: `${SCRIPT}-kv`, className: "KVNamespace", actorId, name: "kv-1" },
      "read",
      [["k"]],
    )) as { rows: ({ value: Uint8Array } | null)[] };
    expect(new TextDecoder().decode(got.rows[0]?.value)).toBe("v1");
    // As workerd's `resolve_peer_actor`: a Worker it does not run, a class that Worker lacks.
    await expect(
      callActor(port, { service: "other", className: "KVNamespace", actorId }, "read", [["k"]]),
    ).rejects.toThrow('Worker "other" not found');
    await expect(
      callActor(port, { service: `${SCRIPT}-kv`, className: "Nope", actorId }, "read", [["k"]]),
    ).rejects.toThrow(`no clustered Durable Object class "Nope" in "${SCRIPT}-kv"`);
  }, 30_000);

  it("a node names another's KV, queue and D1 objects as workerd does", async () => {
    const asked: { service: string; className: string; actorId: string }[] = [];
    const peers = peersOver(
      {
        node: "b",
        locate: async () => undefined,
        nodeAddress: async () => "a:1",
        advertise: async () => {},
      },
      {
        key: KEY,
        scriptName: SCRIPT,
        dial: async () => {
          let b!: RpcConnection;
          // A peer that records what it is asked for, and refuses it.
          const served = new RpcConnection({
            bootstrap: new WorkerdDebugPort$Server({
              async getActor(params) {
                const { service, entrypoint: className, actorId } = params;
                asked.push({ service, className, actorId });
                throw new RpcError("recorded");
              },
              async getEntrypoint() {
                throw new RpcError("recorded");
              },
            }) as never,
            write: (bytes) => b.feed(bytes),
          });
          b = new RpcConnection({ write: (bytes) => served.feed(bytes) });
          stops.push(async () => {
            served.close();
            b.close();
          });
          return b;
        },
      },
    );
    stops.push(async () => peers.close());
    for (const [storage, name, service, className] of [
      ["workerd-state:kv:KVNamespace", "kv-1", `${SCRIPT}-kv`, "KVNamespace"],
      ["workerd-state:queues:QueueShard", "jobs#0", `${SCRIPT}-queues`, "QueueShard"],
      ["workerd-state:d1:D1Database", "db-1", `${SCRIPT}-d1`, "D1Database"],
      ["Counter", "bob", SCRIPT, "Counter"],
    ] as const) {
      const actorId = await workerdActorIdFromName(className, name);
      const ep = await peers.endpoint?.("a", `${storage}/${actorId}`, name);
      if (!ep) throw new Error("no endpoint");
      await expect(ep.call("read", [])).rejects.toThrow("recorded");
      expect(asked.at(-1)).toEqual({ service, className, actorId });
    }
  }, 30_000);

  it("CellB nodes reach each other's KV, queue and D1 objects", async () => {
    const store = memoryObjectStore();
    const a = await node(store);
    const b = await node(store);
    // Each key on the node that did not touch it before: a node keeps what it read or wrote for
    // the read's cacheTtl, as in a workerd cluster (P08n).
    await a.get("/put?key=k1&value=from-a");
    expect(JSON.parse(await b.get("/get?key=k1"))).toBe("from-a");
    await b.get("/put?key=k2&value=from-b");
    expect(JSON.parse(await a.get("/get?key=k2"))).toBe("from-b");
    await a.get(`/sql?q=${encodeURIComponent("CREATE TABLE t (x)")}`);
    await b.get(`/sql?q=${encodeURIComponent("INSERT INTO t VALUES (1)")}`);
    expect(JSON.parse(await a.get(`/sql?q=${encodeURIComponent("SELECT x FROM t")}`))).toEqual([
      { x: 1 },
    ]);
    await a.get("/send?m=one");
    await b.get("/send?m=two");
  }, 60_000);
});
