import type { Container } from "../container.js";
import { CriticalSections } from "./critical-sections.js";
import type { InputGate } from "./gates.js";
import type { DurableObjectId } from "./id.js";
import type { DurableObjectStorage } from "./storage.js";

/**
 * Brands the `DurableObjectState` objects the runtime makes, across copies of this module and
 * realms (a loaded Worker bundles its own): workerd's `DurableObject` takes only one. Set on the
 * class's prototype, so an object inheriting from a state is one too, and a spread copy is not.
 */
export const DURABLE_OBJECT_STATE = Symbol.for("cellb.DurableObjectState");

export const isDurableObjectState = (v: unknown): boolean =>
  !!v && typeof v === "object" && (v as Record<symbol, unknown>)[DURABLE_OBJECT_STATE] === true;

/** `ctx` passed to a Durable Object constructor. */
export class DurableObjectState {
  /** Not readonly: an object woken by id alone gets its recorded name back (celld). */
  id: DurableObjectId;
  readonly storage: DurableObjectStorage;
  readonly #gate: InputGate;
  readonly #waitUntil: (p: Promise<unknown>) => void;

  readonly #onBlockFailure: (e: unknown) => void;
  constructor(
    id: DurableObjectId,
    storage: DurableObjectStorage,
    gate: InputGate,
    waitUntil: (p: Promise<unknown>) => void,
    onBlockFailure: (e: unknown) => void = () => {},
  ) {
    this.#onBlockFailure = onBlockFailure;
    this.id = id;
    this.storage = storage;
    this.#gate = gate;
    this.#waitUntil = waitUntil;
    this.#sections = new CriticalSections(storage);
  }
  readonly #sections: CriticalSections;
  /** Open blockConcurrencyWhile() sections (nested ones are open together). */
  #blockDepth = 0;
  /**
   * No event is delivered to the object until `fn` settles. Sibling sections run one after
   * another, a nested one at once (core/critical-sections.ts).
   */
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
    // As workerd (io-context.h) and celld: at most 64 nested sections; the next throws at once.
    if (this.#blockDepth >= 64)
      throw new Error("blockConcurrencyWhile() calls are nested too deeply.");
    this.#blockDepth++;
    const p = this.#gate.runClosed(() => this.#sections.run(fn)).finally(() => this.#blockDepth--);
    // A failure resets the object even when the caller (typically the
    // constructor) does not await the promise; the rejection is then observed.
    p.catch((e) => this.#onBlockFailure(e));
    return p;
  }
  waitUntil(p: Promise<unknown>): void {
    this.#waitUntil(p);
  }

  /** `ctx.exports`: loopback handles of the Worker's exports (set by the host). */
  exports: Record<string, unknown> = {};
  /**
   * `ctx.restore(params)`: a persistent stub of what the class's `[restore](params)` returns
   * (set by the host; core/persistent-stub.ts).
   */
  restore: (params: unknown) => Promise<unknown> = async () => {
    throw new TypeError("ctx.restore() is not available here");
  };
  /** `ctx.props`: what a facet's class handle was given as `{ props }` (set by the host). */
  props: unknown;
  /** `ctx.container`: the cell's container, for objects of a `containers` class (set by the host). */
  container?: Container;
  /** `ctx.facets`: child objects with their own SQLite (set by the host). */
  facets!: {
    get(name: string, start: () => unknown): Record<string, any>;
    abort(name: string, reason?: unknown): void;
    delete(name: string): Promise<void>;
  };

  // ---- WebSocket hibernation API ------------------------------------------------
  // Sockets accepted here belong to the RUNTIME, not to the object instance: their
  // events are delivered as object events (through the input gate) to
  // webSocketMessage / webSocketClose / webSocketError on whatever instance is live.

  #dispatch?: (fn: (instance: any) => unknown) => Promise<unknown>;
  readonly #sockets = new Map<WebSocketLike, string[]>();
  #autoResponse?: { request: string; response: string };

  /** Set by the ObjectHost: delivers an event to the live instance. */
  attachDispatcher(dispatch: (fn: (instance: any) => unknown) => Promise<unknown>): void {
    this.#dispatch = dispatch;
  }

  acceptWebSocket(ws: WebSocketLike, tags: string[] = []): void {
    if (this.#sockets.has(ws)) throw new Error("WebSocket already accepted");
    if (tags.length > 10) throw new Error("A WebSocket can have at most 10 tags");
    this.#sockets.set(ws, [...tags]);
    (ws as { hibernatable?: boolean }).hibernatable = true;
    // webSocketMessage() gets string | ArrayBuffer, whatever the pair's default binaryType.
    (ws as { binaryType?: string }).binaryType = "arraybuffer";
    // As workerd's, whatever web_socket_auto_reply_to_close says: a hibernatable end never
    // replies to a close frame by itself; webSocketClose() sees it CLOSING, and its close() is
    // the reply.
    ws.accept({ allowHalfOpen: true });
    const deliver = (fn: (o: any) => unknown) => this.#dispatch?.(fn).catch(() => {});
    ws.addEventListener("message", (e: MessageEvent) => {
      const auto = this.#autoResponse;
      if (auto && e.data === auto.request) {
        ws.send(auto.response);
        return;
      }
      void deliver((o) => o.webSocketMessage?.(ws, e.data));
    });
    ws.addEventListener("close", (e: CloseEvent) => {
      this.#sockets.delete(ws);
      void deliver((o) => o.webSocketClose?.(ws, e.code, e.reason, e.wasClean));
    });
    ws.addEventListener(
      "error",
      (e: Event) => void deliver((o) => o.webSocketError?.(ws, (e as ErrorEvent).error ?? e)),
    );
  }

  getWebSockets(tag?: string): WebSocketLike[] {
    return [...this.#sockets]
      .filter(([, tags]) => tag === undefined || tags.includes(tag))
      .map(([ws]) => ws);
  }

  getTags(ws: WebSocketLike): string[] {
    const tags = this.#sockets.get(ws);
    if (!tags) throw new Error("WebSocket was not accepted with acceptWebSocket()");
    return [...tags];
  }

  setWebSocketAutoResponse(pair?: { request: string; response: string }): void {
    this.#autoResponse = pair;
  }
  getWebSocketAutoResponse(): { request: string; response: string } | null {
    return this.#autoResponse ?? null;
  }
}

// Every state the runtime makes is one to `DurableObject`'s constructor (isDurableObjectState).
Object.defineProperty(DurableObjectState.prototype, DURABLE_OBJECT_STATE, { value: true });

/** The server end of a WebSocketPair, as seen by the hibernation API. */
export interface WebSocketLike {
  accept(options?: { allowHalfOpen?: boolean }): void;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, fn: (e: any) => void): void;
}
