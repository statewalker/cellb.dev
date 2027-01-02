// Adds `sandbox.ports.fetch(port, request)` and `sandbox.ports.connect(port)` to @wasmer/sdk, host
// filesystem mounts, and the "bridge" network mode (below). Each step is skipped when present.
// Both wrap methods the SDK's wasm core already has (`handleHttpRequest`, `connectTcp`) but the
// public `Ports` class keeps private behind `#core`. This is the change to ask upstream for.
//
// Regenerates patches/@wasmer__sdk@0.19.1.patch:
//   pnpm patch @wasmer/sdk@0.19.1 --edit-dir <dir>
//   node packages/containers/scripts/patch-wasmer-sdk.mjs <dir>
//   pnpm patch-commit <dir>
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const file = join(process.argv[2], "dist/index.js");
const MARK = "/* cellb: ports.fetch/connect, mounts */";
let src = readFileSync(file, "utf8");
const portsDone = src.includes(MARK) || src.includes("cellb-w0: ports.fetch/connect");
if (!portsDone) {
  const anchor =
    "    constructor(core) {\n        this.#core = core;\n    }\n    /**\n     * Wait until a guest TCP listener";
  if (!src.includes(anchor)) throw new Error("patch anchor not found: @wasmer/sdk changed");
  const methods = `    constructor(core) {
        this.#core = core;
    }
    ${MARK}
    /** Send one HTTP request to a guest TCP listener, with no ServiceWorker and no host port. */
    async fetch(port, request) {
        const validPort = validateInteger("port", port, 1, 65_535);
        const req = request instanceof Request ? request : new Request(request);
        const url = new URL(req.url);
        const body = new Uint8Array(await req.arrayBuffer());
        const headers = [...req.headers.entries()];
        const res = await rethrow(this.#core.handleHttpRequest(validPort, req.method, url.pathname + url.search, headers, body));
        const status = res.status;
        const noBody = req.method === "HEAD" || status === 204 || status === 304 || (status >= 100 && status < 200);
        return new Response(noBody ? null : Uint8Array.from(res.body), { status, statusText: res.statusText, headers: res.headers });
    }
    /** Open a raw TCP connection to a guest listener: { readable, writable, close() }. */
    connect(port) {
        const validPort = validateInteger("port", port, 1, 65_535);
        const conn = this.#core.connectTcp(validPort);
        let closed = false;
        const close = () => { if (!closed) { closed = true; try { conn.close(); } catch {} } };
        const readable = new ReadableStream({
            async pull(controller) {
                const chunk = await rethrow(conn.read());
                if (!chunk || chunk.length === 0) controller.close();
                else controller.enqueue(Uint8Array.from(chunk));
            },
            cancel: close,
        }, { highWaterMark: 0 });
        const writable = new WritableStream({
            async write(chunk) {
                for (let i = 0; i < chunk.length; i += 65_536) await rethrow(conn.write(chunk.subarray(i, i + 65_536)));
            },
            close() { conn.shutdownWrite(); },
            abort: close,
        });
        return { readable, writable, close };
    }
    /**
     * Wait until a guest TCP listener`;
  src = src.replace(anchor, methods);
  // Host filesystem mounts: `sandboxes.create({ mounts: [{ path, id, readOnly }], storage: id })`.
  // The core already has SandboxBuilderCore.mountHost / storageHost; the public API does not pass them.
  const envLoop = `        for (const [key, value] of Object.entries(options.env ?? {})) {
            builder.env(key, value);
        }
`;
  if (!src.includes(envLoop)) throw new Error("patch anchor (env loop) not found");
  src = src.replace(
    envLoop,
    `${envLoop}        for (const m of options.mounts ?? []) {
            builder.mountHost(m.path, m.id, !!m.readOnly);
        }
        if (options.storage !== undefined)
            builder.storageHost(options.storage);
`,
  );
  writeFileSync(file, src);
  console.log("patched", file);
  // Node pool workers: install the synchronous host-filesystem bridge, as browser workers do.
  const nodeWorker = join(dirname(file), "node-worker.js");
  let nw = readFileSync(nodeWorker, "utf8");
  const nwAnchor = `installCapiObjectBridge((message, transfer = []) => port.postMessage(message, transfer));`;
  if (!nw.includes(nwAnchor)) throw new Error("patch anchor (node-worker) not found");
  nw =
    `import { installHostFileSystemWorkerBridge as __cellbFsBridge } from "./host-filesystem.js";\n` +
    nw.replace(nwAnchor, `${nwAnchor}\n${MARK}`);
  // after globalThis.postMessage is defined:
  nw = nw.replace(
    /(Object\.defineProperty\(globalThis, "postMessage", \{[\s\S]*?\}\);)/,
    "$1\n__cellbFsBridge();",
  );
  writeFileSync(nodeWorker, nw);
  console.log("patched", nodeWorker);
}

// The "bridge" network mode (cellb-w1, outbound intercepts: src/outbound/wasmer-bridge.ts):
// `sandboxes.create({ network: { mode: "bridge", bridge, peers, upstream } })` hands the guest's
// DNS and TCP to a caller's bridge, through the core's WISP path (`networkWisp`). Custom bridges
// are found by id (from 0x40000000) before the SDK's own, in Node and in browsers.
const W1 = "/* cellb-w1: a caller's network bridge (outbound intercepts) */";
const index = join(dirname(file), "index.js");
let ix = readFileSync(index, "utf8");
if (!ix.includes(W1)) {
  const elseNet = `        else {
            builder.network(network.mode);
        }
        try {
            if ((network.mode === "http" || network.mode === "wisp") && network.peers !== undefined) {`;
  if (!ix.includes(elseNet)) throw new Error("patch anchor (network mode) not found");
  ix = ix.replace(
    elseNet,
    `        else if (network.mode === "bridge") {
            ${W1}
            const bridge = network.bridge;
            if (bridge === null || typeof bridge !== "object" || typeof bridge.id !== "number" || bridge.id < 0x40000000) {
                throw new WasmerError("a network bridge needs a numeric id of at least 0x40000000", "INVALID_ARGUMENT");
            }
            const registry = (globalThis.__wasmerCustomNetworkBridges ??= new Map());
            registry.set(bridge.id, bridge);
            if (network.upstream === "host") {
                const host = await this.createHostNetworkBridge();
                bridge.setUpstream(host);
            }
            await this.installBridgeNetworkGlobals();
            networkBridge = { close() { registry.delete(bridge.id); bridge.close?.(); } };
            builder.networkWisp(bridge);
        }
        else {
            builder.network(network.mode);
        }
        try {
            if ((network.mode === "http" || network.mode === "wisp" || network.mode === "bridge") && network.peers !== undefined) {`,
  );
  const closeDoc = "    /** Close the client and release its workers and runtime resources. */";
  if (!ix.includes(closeDoc)) throw new Error("patch anchor (close) not found");
  ix = ix.replace(
    closeDoc,
    `    /* cellb-w1: hooks of the "bridge" network mode; the Node client overrides them */
    async createHostNetworkBridge() {
        throw new WasmerError("the host network is only available from the Node entrypoint", "CAPABILITY_UNAVAILABLE");
    }
    async installBridgeNetworkGlobals() {
        const wisp = await import("./wisp-network.js");
        wisp.installWispNetworkGlobals();
    }
${closeDoc}`,
  );
  writeFileSync(index, ix);
  const node = join(dirname(file), "node.js");
  let nd = readFileSync(node, "utf8");
  nd = nd.replace(
    "    async closeCore(client) {",
    `    /* cellb-w1: the "bridge" network mode's host upstream, and its globals (already installed) */
    async createHostNetworkBridge() {
        return new NodeNetworkBridge();
    }
    async installBridgeNetworkGlobals() { }
    async closeCore(client) {`,
  );
  writeFileSync(node, nd);
  for (const name of ["node-network.js", "wisp-network.js"]) {
    const p = join(dirname(file), name);
    const s = readFileSync(p, "utf8");
    const a = "function bridgeFor(id) {\n    const bridge = bridges.get(id);";
    if (!s.includes(a)) throw new Error(`patch anchor (${name} bridgeFor) not found`);
    writeFileSync(
      p,
      s.replace(
        a,
        `function bridgeFor(id) {\n    /* cellb-w1: a caller's bridge ("bridge" network mode) */\n    const bridge = globalThis.__wasmerCustomNetworkBridges?.get(id) ?? bridges.get(id);`,
      ),
    );
  }
  const types = join(dirname(file), "index.d.ts");
  let dt = readFileSync(types, "utf8");
  const wispType =
    '/** Browser TCP/DNS egress over WISP, plus browser HTTP ingress. */\n | {\n    mode: "wisp";';
  if (!dt.includes(wispType)) throw new Error("patch anchor (index.d.ts) not found");
  dt = dt.replace(
    wispType,
    `/** cellb-w1: TCP and DNS egress through a caller's network bridge, plus HTTP ingress. */
 | {
    mode: "bridge";
    /** Omit to share localhost with this client; [] isolates, [sandbox] links explicitly. */
    peers?: readonly Sandbox[];
    /** The bridge: \`id\` (at least 0x40000000), \`setWakeCallback\`, \`resolve\`, \`connectTcp\` and the \`socket*\` calls. */
    bridge: NetworkBridge;
    /** "host" (Node): a host network bridge is handed to \`bridge.setUpstream()\` before the sandbox starts. */
    upstream?: "host";
}
${wispType}`,
  );
  dt = dt.replace(
    "export type PackageLoadPhase",
    `/** cellb-w1: what the "bridge" network mode calls (the shape of the WISP and Node bridges). */
export interface NetworkBridge {
    readonly id: number;
    setWakeCallback(callback: (id: number, event: string) => boolean | void): void;
    setUpstream?(upstream: NetworkBridge): void;
    resolve(host: string): Promise<string[]>;
    connectTcp(local: string, peer: string): Promise<{ id: number; local: string; peer: string }>;
    socketRead(id: number, maximum: number): Uint8Array | null | undefined;
    socketWrite(id: number, bytes: Uint8Array): number;
    socketFlush(id: number): boolean;
    socketClose(id: number): void;
    socketReadable(id: number): number;
    socketWritable(id: number): number;
    socketSetNoDelay(id: number, enabled: boolean): void;
    socketSetKeepAlive(id: number, enabled: boolean): void;
    socketRefresh(id: number): void;
    close?(): void;
}
export type PackageLoadPhase`,
  );
  writeFileSync(types, dt);
  console.log("patched the bridge network mode");
}

// The "bridge" mode takes only the globals of wisp-network.js, and a page serves the SDK's files
// unbundled, where a package's name cannot be resolved: the WISP client is loaded when it connects.
const wispFile = join(dirname(file), "wisp-network.js");
const wispImport = 'import { client as wisp } from "@mercuryworkshop/wisp-js/client";\n';
let wn = readFileSync(wispFile, "utf8");
if (wn.includes(wispImport)) {
  // Before the URL is read: `setUrl()` during the load must not be lost.
  const use = "    async #connect() {\n        let url = this.#url;";
  if (!wn.includes(use)) throw new Error("patch anchor (wisp-network.js client) not found");
  wn = wn
    .replace(wispImport, "/* cellb: loaded on use */\nlet wisp;\n")
    .replace(
      use,
      use.replace(
        "\n",
        '\n        wisp ??= (await import("@mercuryworkshop/wisp-js/client")).client;\n',
      ),
    );
  writeFileSync(wispFile, wn);
  console.log("patched the WISP client's import");
}
