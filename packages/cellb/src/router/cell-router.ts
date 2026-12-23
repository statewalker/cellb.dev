import { idFromName, namespaceKey } from "../core/id.js";
import { defaultStorageFormat } from "../core/object-tables.js";
import { shardOf } from "../core/shard.js";
import { errorResponse, stripControl } from "../transport/cells-http.js";
import { H, type Send } from "../transport/cells-link.js";
import {
  type ControlMessage,
  type ControlPort,
  PortRendezvous,
  shardOfControlId,
} from "../ws/control.js";

export interface CellRouterOptions {
  shards: number;
  /** Durable Object binding → class name, as in wrangler config. */
  bindings: Record<string, string>;
  /**
   * The ids' derivation: the format the shards' runtimes keep their objects in, which the router
   * does not see (their data does). Default: workerd's, unless `CELLB_STORAGE_FORMAT=celld`.
   */
  format?: "celld" | "workerd";
  /** The Worker script's name: ids derive from it (default "worker", as the runtime's). */
  scriptName?: string;
  /** Called when a request needs a shard that has no live link (e.g. ask pages to re-attach). */
  onMissingShard?: (shard: number) => void;
  /** How long a request waits for its shard to be attached (default 10 s). */
  attachTimeoutMs?: number;
  /**
   * Liveness probe of the owner that attached `token`. Polled every
   * `livenessIntervalMs` while the shard has requests in flight; `false`
   * invalidates the link. In a ServiceWorker: is the shard's Web Lock still
   * held by the same holder? (MessagePort has no close event in Chromium.)
   */
  isAlive?: (shard: number, token: unknown) => Promise<boolean>;
  livenessIntervalMs?: number;
  /**
   * Event-driven liveness (preferred over polling): resolves when the owner that
   * attached `token` is gone. Browser: a pending request on the owner's own Web
   * Lock, granted the moment its worker/tab dies. Node: worker "exit".
   */
  watchOwner?: (shard: number, token: unknown) => Promise<unknown>;
}

/** Thrown into in-flight requests of a shard whose owner is gone (CF: "Durable Object reset"). */
export class ShardOwnerLostError extends Error {
  constructor(shard: number) {
    super(`Owner of cell shard ${shard} was lost; the request may or may not have been applied`);
    this.name = "ShardOwnerLostError";
  }
}

interface Link {
  send: Send;
  token: unknown;
  inflight: Set<AbortController>;
  ctl?: ControlPort;
  /** Being handed over: no new requests (they wait for the next owner), the current ones finish. */
  draining?: boolean;
}

/**
 * The single "server" of an origin (ServiceWorker, page or Node main thread):
 * knows which shard owns which cell and holds one HTTP link per shard worker.
 *
 * - `ingress(req)`: public requests → any live shard's Worker `fetch`. Control
 *   headers are stripped first, so clients cannot address objects directly.
 * - `internal(req)`: requests from shard workers (DO → DO across shards) →
 *   forwarded to the owning shard, control headers intact.
 */
export class CellRouter {
  readonly #opts: CellRouterOptions;
  readonly #links = new Map<number, Link>();
  #watchdog: ReturnType<typeof setInterval> | undefined;
  readonly #waiters = new Map<number, (() => void)[]>();
  #rr = 0;
  #wsSeq = 0;
  readonly #wsShard = new Map<string, number>();
  readonly #ports = new PortRendezvous();

  constructor(opts: CellRouterOptions) {
    this.#opts = opts;
  }

  get attachedShards(): number[] {
    return [...this.#links]
      .filter(([, l]) => !l.draining)
      .map(([shard]) => shard)
      .sort((a, b) => a - b);
  }

  /**
   * Attaches the link of a shard. Replacing a link means the previous owner is
   * gone (Web Locks / leases guarantee a single live owner): its in-flight
   * requests fail at once instead of hanging on a dead port.
   */
  attach(shard: number, send: Send, token?: unknown, ctl?: ControlPort): void {
    const prev = this.#links.get(shard);
    this.#links.set(shard, { send, token, inflight: new Set(), ctl });
    if (ctl) {
      ctl.onmessage = (e) => this.#onControl(e.data as ControlMessage);
      ctl.start?.();
    }
    if (prev) this.#fail(shard, prev);
    if (token !== undefined && this.#opts.watchOwner)
      this.#opts.watchOwner(shard, token).then(
        () => this.#links.get(shard)?.token === token && this.detach(shard),
        () => {},
      );
    for (const wake of this.#waiters.get(shard) ?? []) wake();
    this.#waiters.delete(shard);
  }

  detach(shard: number, send?: Send): void {
    const link = this.#links.get(shard);
    if (!link || (send && link.send !== send)) return;
    this.#links.delete(shard);
    this.#fail(shard, link);
  }

  /**
   * A planned hand-over of `shard`: new requests wait for the next owner to attach, the ones in
   * flight get up to `timeoutMs` to finish, then the link goes (the rest fail as when an owner is
   * lost). Only the link attached with `token` is drained.
   */
  async drain(shard: number, token: unknown, timeoutMs: number): Promise<void> {
    const link = this.#links.get(shard);
    if (!link || link.token !== token) return;
    link.draining = true;
    const end = Date.now() + timeoutMs;
    while (link.inflight.size && Date.now() < end && this.#links.get(shard) === link)
      await new Promise((r) => setTimeout(r, 20));
    this.detach(shard, link.send);
  }

  /** Number of requests currently forwarded to a shard (diagnostics/tests). */
  inflight(shard: number): number {
    return this.#links.get(shard)?.inflight.size ?? 0;
  }

  /**
   * WebSocket ingress (a ServiceWorker cannot intercept WebSockets): asks a live
   * shard, over its control channel, to run the Worker's fetch with an Upgrade
   * request; resolves with the client end's port (transfer it to the page).
   */
  async connectWebSocket(url: string, protocols: string[] = [], headers?: [string, string][]) {
    const shard = this.#pick();
    const link = await this.#linkFor(shard);
    if (!link.ctl) throw new Error(`shard ${shard} has no control channel: WebSockets unavailable`);
    const id = `r:${++this.#wsSeq}`;
    this.#wsShard.set(id, shard);
    link.ctl.postMessage({ t: "ws-connect", id, url, protocols, headers } satisfies ControlMessage);
    try {
      return await this.#ports.wait(id);
    } finally {
      this.#wsShard.delete(id);
    }
  }

  #onControl(m: ControlMessage): void {
    if (m.t !== "ws-accept" && m.t !== "ws-refuse") return;
    const target = shardOfControlId(m.id);
    if (target !== undefined) {
      // Cross-shard hand-over: the Worker that asked lives in shard `target`.
      const ctl = this.#links.get(target)?.ctl;
      if (!ctl) {
        if (m.t === "ws-accept") m.port.close();
        return;
      }
      ctl.postMessage(m, m.t === "ws-accept" ? [m.port as unknown as Transferable] : []);
      return;
    }
    this.#ports.deliver(
      m.id,
      m.t === "ws-accept" ? { port: m.port, protocol: m.protocol } : new Error(m.message),
    );
  }

  #fail(shard: number, link: Link): void {
    this.#ports.failAll((id) => this.#wsShard.get(id) === shard, new ShardOwnerLostError(shard));
    for (const ac of link.inflight) ac.abort(new ShardOwnerLostError(shard));
    link.inflight.clear();
  }

  /** Forwards with an abort handle; the handle lives until the response body ends. */
  async #forward(shard: number, req: Request): Promise<Response> {
    const link = await this.#linkFor(shard);
    const ac = new AbortController();
    link.inflight.add(ac);
    this.#ensureWatchdog();
    const done = () => link.inflight.delete(ac);
    const lost = new Promise<never>((_, reject) =>
      ac.signal.addEventListener("abort", () => reject(ac.signal.reason), { once: true }),
    );
    lost.catch(() => {});
    try {
      const signal = AbortSignal.any([req.signal, ac.signal]);
      const res = await Promise.race([
        link.send(new Request(req, { signal, duplex: "half" } as RequestInit)),
        lost,
      ]);
      if (!res.body) return (done(), res);
      const { readable, writable } = new TransformStream();
      res.body.pipeTo(writable, { signal: ac.signal }).then(done, done);
      return new Response(readable, res);
    } catch (e) {
      done();
      throw ac.signal.aborted ? ac.signal.reason : e;
    }
  }

  #ensureWatchdog(): void {
    if (this.#watchdog || !this.#opts.isAlive) return;
    this.#watchdog = setInterval(async () => {
      const busy = [...this.#links].filter(([, l]) => l.inflight.size > 0);
      if (!busy.length) {
        clearInterval(this.#watchdog);
        this.#watchdog = undefined;
        return;
      }
      for (const [shard, link] of busy) {
        const alive = await this.#opts.isAlive!(shard, link.token).catch(() => true);
        if (!alive && this.#links.get(shard) === link) this.detach(shard);
      }
    }, this.#opts.livenessIntervalMs ?? 1000);
  }

  /**
   * The shard for ingress: the live one with the fewest requests in flight (a long request
   * keeps its shard busy, wherever its Durable Objects run), round robin among equals.
   */
  #pick(): number {
    const live = this.attachedShards;
    if (!live.length) return 0;
    const start = this.#rr++ % live.length;
    let best = live[start];
    for (let i = 1; i < live.length; i++) {
      const s = live[(start + i) % live.length];
      if (this.inflight(s) < this.inflight(best)) best = s;
    }
    return best;
  }

  ingress = async (req: Request): Promise<Response> => {
    const shard = this.#pick();
    try {
      // The page's cookies and fetch metadata (set by the ServiceWorker) go on to the shard. Not
      // its source (H.origin…): a public ingress' client would set them over its real ones.
      return await this.#forward(shard, stripControl(req, [H.cookie, H.fetchMode, H.fetchDest]));
    } catch (e) {
      return new Response(`Cell shard ${shard} unavailable: ${(e as Error).message}`, {
        status: 503,
      });
    }
  };

  internal = async (req: Request): Promise<Response> => {
    const kind = req.headers.get(H.kind);
    try {
      if (kind === "describe") return Response.json({ bindings: this.#opts.bindings });
      if (kind !== "fetch" && kind !== "rpc") return await this.ingress(req);
      return await this.#forward(this.shardOfRequest(req), req);
    } catch (e) {
      return errorResponse(e, 503);
    }
  };

  shardOfRequest(req: Request): number {
    const explicit = req.headers.get(H.shard);
    if (explicit !== null) {
      const shard = Number(explicit);
      if (Number.isInteger(shard) && shard >= 0 && shard < this.#opts.shards) return shard;
      throw new Error(`Invalid cell shard "${explicit}"`);
    }
    const binding = req.headers.get(H.binding) ?? "";
    const target = req.headers.get(H.target) ?? "";
    const className = this.#opts.bindings[binding];
    if (!className) throw new Error(`Unknown Durable Object binding "${binding}"`);
    const hex = target.startsWith("name:")
      ? idFromName(
          namespaceKey(
            this.#opts.scriptName ?? "worker",
            className,
            this.#opts.format ?? defaultStorageFormat(),
          ),
          target.slice(5),
        ).toString()
      : target.slice(3);
    return shardOf(hex, this.#opts.shards);
  }

  async #linkFor(shard: number): Promise<Link> {
    const link = this.#links.get(shard);
    if (link && !link.draining) return link;
    this.#opts.onMissingShard?.(shard);
    const timeout = this.#opts.attachTimeoutMs ?? 10_000;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(
        () => reject(new Error(`shard ${shard} not attached within ${timeout} ms`)),
        timeout,
      );
      const list = this.#waiters.get(shard) ?? [];
      list.push(() => (clearTimeout(t), resolve()));
      this.#waiters.set(shard, list);
    });
    return this.#links.get(shard)!;
  }
}
