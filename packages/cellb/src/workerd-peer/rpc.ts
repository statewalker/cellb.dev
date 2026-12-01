/**
 * A two-party Cap'n Proto RPC connection (protocol level 1), as workerd's kj RPC system speaks
 * it, on capnp-es's serialization and its `Client` / `Answer` abstractions, so the generated
 * interface code (schema/) runs over it. capnp-es's own `Conn` is not used: against kj it drops
 * pipelined calls on an answer, ignores Release, Resolve and Disembargo, and answers no unknown
 * message (statewalker/cellb.dev#270).
 *
 * - Questions (calls this side makes) are pipelined: a call on a result not back yet goes out at
 *   once, targeting `promisedAnswer`.
 * - Answers (calls the peer makes) run on the local capability; calls the peer pipelines on an
 *   answer are delivered, in order, once it settles.
 * - Capabilities this side passes are exports, counted per reference sent and released by the
 *   peer's Release; capabilities the peer passes are imports, released when their client is
 *   closed or collected.
 * - A promise import that resolves keeps being called through the promise (kj forwards those
 *   calls), so no embargo is ever needed here; the resolution's own reference is released.
 *   A Disembargo the peer loops back is answered at once: calls are delivered as they arrive.
 */
import * as $ from "capnp-es";
import {
  CapDescriptor,
  Disembargo_Context,
  Exception_Type,
  Message_Which,
  MessageTarget,
  type Payload,
  PromisedAnswer_Op,
  Resolve_Which,
  Return_Which,
  Message as RpcMessage,
} from "./schema/capnp/rpc.js";

type Struct = $.Struct;
type AnyCall = Parameters<$.Server["call"]>[0];
type Transform = { field: number }[];
/** capnp-es's Answer (structural: the package does not export the type). */
export interface Answer {
  struct(): Promise<Struct>;
  pipelineCall(transform: Transform, call: AnyCall): Answer;
  pipelineClose(transform: Transform): void;
}
/** capnp-es's Client. */
export interface Client {
  call(call: AnyCall): Answer;
  close(): void;
}
/** A struct of any shape, to follow pointer fields through (pipeline transforms). */
class AnyStruct extends $.Struct {
  static readonly _capnp = { displayName: "AnyStruct", id: "0", size: new $.ObjectSize(0, 0) };
}

/** kj exception details workerd's cluster reads (jsg/exception.h). */
export const DETAIL = {
  /** The request did not reach the object: it may be sent again. */
  requestNotDelivered: 0x1a07d0b6559baea6n,
  /** The object refused it as its predecessor: with the above, a `moved` answer. */
  actorPredecessorRejected: 0xaef1c0c972f21fe7n,
} as const;

/** The peer's failure of a call, or of the connection. */
export class RpcError extends Error {
  readonly type: string;
  readonly details: Map<bigint, Uint8Array>;
  constructor(reason: string, type = "failed", details = new Map<bigint, Uint8Array>()) {
    super(reason);
    this.name = "RpcError";
    this.type = type;
    this.details = details;
  }
  /** workerd's `moved`: this instance does not own the object; ask the bucket again. */
  get moved(): boolean {
    return (
      this.details.has(DETAIL.requestNotDelivered) &&
      this.details.has(DETAIL.actorPredecessorRejected)
    );
  }
  /** A `moved` answer, as workerd marks one. */
  static moved(reason: string): RpcError {
    return new RpcError(
      reason,
      "failed",
      new Map([
        [DETAIL.requestNotDelivered, new Uint8Array()],
        [DETAIL.actorPredecessorRejected, new Uint8Array()],
      ]),
    );
  }
}

const SET_PIPELINE = Symbol("cellb.rpc.setPipeline");
/**
 * Capnp's `setPipeline`: from a server method, lets the caller's pipelined calls on these results
 * go ahead while the method still runs (kj's HttpService.request does this with `requestBody`,
 * so the body streams while the request is in flight).
 */
export function setPipeline(results: Struct): void {
  (results as unknown as Record<symbol, (() => void) | undefined>)[SET_PIPELINE]?.();
}

/**
 * A capability this side exports as a promise (`senderPromise`): calls wait for it, and the peer
 * learns its resolution by a Resolve message, null included (workerd's JsRpcSession resolves to
 * null when the session is over).
 */
export class PromisedCap implements Client {
  readonly promise: Promise<Client | null>;
  constructor(promise: Promise<Client | null>) {
    this.promise = promise;
    this.promise.catch(() => {});
  }
  call(call: AnyCall): Answer {
    return new PromiseAnswer(
      this.promise.then((c) =>
        c ? c.call(call) : new ErrorAnswer(new RpcError("null capability")),
      ),
    );
  }
  close(): void {
    this.promise.then(
      (c) => c?.close(),
      () => {},
    );
  }
}

/** An answer that is a promise of another answer. */
class PromiseAnswer implements Answer {
  readonly #p: Promise<Answer>;
  constructor(p: Promise<Answer>) {
    this.#p = p;
    p.catch(() => {}); // surfaced through struct()
  }
  struct(): Promise<Struct> {
    return this.#p.then((a) => a.struct());
  }
  pipelineCall(transform: Transform, call: AnyCall): Answer {
    return new PromiseAnswer(this.#p.then((a) => a.pipelineCall(transform, call)));
  }
  pipelineClose(): void {}
}
/** A capability that is a promise of another one: calls wait for it, in order. */
class PromiseClient implements Client {
  readonly #p: Promise<Client>;
  constructor(p: Promise<Client>) {
    this.#p = p;
    p.catch(() => {});
  }
  /** The capability, once known. */
  get settled(): Promise<Client> {
    return this.#p;
  }
  call(call: AnyCall): Answer {
    return new PromiseAnswer(this.#p.then((c) => c.call(call)));
  }
  close(): void {
    this.#p.then(
      (c) => c.close(),
      () => {},
    );
  }
}
class ErrorAnswer implements Answer {
  readonly #e: Error;
  constructor(e: Error) {
    this.#e = e;
  }
  struct(): Promise<Struct> {
    return Promise.reject(this.#e);
  }
  pipelineCall(): Answer {
    return this;
  }
  pipelineClose(): void {}
}
class ErrorClient implements Client {
  readonly #e: Error;
  constructor(e: Error) {
    this.#e = e;
  }
  call(): Answer {
    return new ErrorAnswer(this.#e);
  }
  close(): void {}
}

/** The client a pointer in results names after `transform` (struct fields, then a capability). */
function resolveCap(content: $.Pointer | undefined, transform: Transform): Client {
  try {
    let p = content;
    for (const op of transform) {
      if (!p || $.utils.isNull(p)) break;
      const s = $.utils.getAs(AnyStruct, p);
      p = $.utils.getPointer(op.field, s);
    }
    if (!p || $.utils.isNull(p)) return new ErrorClient(new RpcError("null capability"));
    const iface = $.Interface.fromPointer(p);
    const c = iface?.getClient();
    return (c as Client | null) ?? new ErrorClient(new RpcError("not a capability"));
  } catch (e) {
    return new ErrorClient(e as Error);
  }
}

/** A capability the peer hosts. */
class ImportClient implements Client {
  readonly conn: RpcConnection;
  readonly id: number;
  constructor(conn: RpcConnection, id: number) {
    this.conn = conn;
    this.id = id;
  }
  call(call: AnyCall): Answer {
    return this.conn.sendCall({ importedCap: this.id }, call);
  }
  close(): void {
    this.conn.releaseImport(this.id);
  }
}

/** A call this side made. */
class Question implements Answer {
  readonly conn: RpcConnection;
  readonly id: number;
  readonly results: Promise<$.Pointer | undefined>;
  readonly ResultsClass?: new (
    ...a: never[]
  ) => Struct;
  settled?: { content?: $.Pointer; error?: Error };
  resolve!: (p: $.Pointer | undefined) => void;
  reject!: (e: Error) => void;
  constructor(conn: RpcConnection, id: number, ResultsClass?: new (...a: never[]) => Struct) {
    this.conn = conn;
    this.id = id;
    this.ResultsClass = ResultsClass;
    this.results = new Promise((res, rej) => {
      this.resolve = (p) => {
        this.settled = { content: p };
        res(p);
      };
      this.reject = (e) => {
        this.settled = { error: e };
        rej(e);
      };
    });
    this.results.catch(() => {});
  }
  struct(): Promise<Struct> {
    return this.results.then((p) => {
      if (!this.ResultsClass) throw new RpcError("no results class");
      return $.utils.getAs(this.ResultsClass as never, p as $.Pointer) as Struct;
    });
  }
  pipelineCall(transform: Transform, call: AnyCall): Answer {
    if (this.settled?.error) return new ErrorAnswer(this.settled.error);
    if (this.settled) return resolveCap(this.settled.content, transform).call(call);
    return this.conn.sendCall({ promisedAnswer: { questionId: this.id, transform } }, call);
  }
  pipelineClose(): void {}
}

/** A call the peer made: its results, and the exports sent with them. */
interface AnswerEntry {
  content: Promise<$.Pointer | undefined>;
  exported: number[];
  finished: boolean;
}

interface Export {
  client: Client;
  refs: number;
}

const finalizer =
  typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry<() => void>((release) => release())
    : undefined;

export interface RpcConnectionOptions {
  /** The capability answered to the peer's Bootstrap. */
  bootstrap?: Client;
  /** Writes one framed message to the peer. */
  write(bytes: Uint8Array): void;
  /** Called once when the connection ends (an Abort, an error, or close()). */
  onClose?(error?: Error): void;
  /** Debugging: each message, in ("<-") and out ("->"). */
  trace?(line: string): void;
}

export class RpcConnection {
  readonly #o: RpcConnectionOptions;
  #nextQuestion = 0;
  readonly #questions = new Map<number, Question>();
  readonly #answers = new Map<number, AnswerEntry>();
  #nextExport = 0;
  readonly #exports = new Map<number, Export>();
  readonly #exportIds = new Map<Client, number>();
  readonly #imports = new Map<number, { refs: number; client: ImportClient }>();
  #closed?: Error;
  #buf = new Uint8Array(0);

  constructor(o: RpcConnectionOptions) {
    this.#o = o;
  }

  get closed(): boolean {
    return this.#closed !== undefined;
  }
  readonly #onClosed: ((e: Error) => void)[] = [];
  /** Called once the connection has ended. */
  onClosed(cb: (e: Error) => void): void {
    if (this.#closed) cb(this.#closed);
    else this.#onClosed.push(cb);
  }

  /** The peer's bootstrap capability. */
  bootstrap(): Client {
    const q = this.#newQuestion();
    const m = new $.Message().initRoot(RpcMessage);
    m._initBootstrap().questionId = q.id;
    this.#send(m);
    return { call: (c) => q.pipelineCall([], c), close() {} };
  }

  /** Bytes from the peer: complete messages are handled at once. */
  feed(chunk: Uint8Array): void {
    if (this.#closed) return;
    const buf = new Uint8Array(this.#buf.length + chunk.length);
    buf.set(this.#buf);
    buf.set(chunk, this.#buf.length);
    let at = 0;
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    for (;;) {
      if (buf.length - at < 4) break;
      const n = view.getUint32(at, true) + 1;
      let h = 4 + 4 * n;
      if (h % 8) h += 4;
      if (buf.length - at < h) break;
      let size = 0;
      for (let k = 0; k < n; k++) size += view.getUint32(at + 4 + 4 * k, true) * 8;
      if (buf.length - at < h + size) break;
      const frame = buf.slice(at, at + h + size);
      at += h + size;
      try {
        this.#handle(new $.Message(frame.buffer, false).getRoot(RpcMessage));
      } catch (e) {
        this.abort(e as Error);
        return;
      }
    }
    this.#buf = buf.slice(at);
  }

  /** Ends the connection: every question fails, every export is dropped. */
  close(error: Error = new RpcError("connection closed", "disconnected")): void {
    if (this.#closed) return;
    this.#closed = error;
    for (const q of this.#questions.values()) q.reject(error);
    this.#questions.clear();
    for (const e of this.#exports.values()) e.client.close();
    this.#exports.clear();
    this.#exportIds.clear();
    this.#o.onClose?.(error);
    for (const cb of this.#onClosed.splice(0)) cb(error);
  }
  /** Tells the peer why, then closes. */
  abort(error: Error): void {
    if (this.#closed) return;
    try {
      const m = new $.Message().initRoot(RpcMessage);
      const a = m._initAbort();
      a.reason = error.message;
      a.type = Exception_Type.FAILED;
      this.#send(m);
    } catch {
      // the transport is gone
    }
    this.close(error);
  }

  // ---- sending

  #send(m: RpcMessage): void {
    if (this.#closed) throw this.#closed;
    this.#o.trace?.(`-> ${summarize(m)}`);
    this.#o.write(new Uint8Array(m.segment.message.toArrayBuffer()));
  }
  #newQuestion(ResultsClass?: new (...a: never[]) => Struct): Question {
    let id = this.#nextQuestion;
    while (this.#questions.has(id)) id++;
    this.#nextQuestion = id + 1;
    const q = new Question(this, id, ResultsClass);
    this.#questions.set(id, q);
    return q;
  }

  /** Sends a call to an import or to a promised answer. */
  sendCall(
    target:
      | { importedCap: number }
      | { promisedAnswer: { questionId: number; transform: Transform } },
    call: AnyCall,
  ): Answer {
    if (this.#closed) return new ErrorAnswer(this.#closed);
    const q = this.#newQuestion(call.method.ResultsClass as never);
    try {
      const m = new $.Message().initRoot(RpcMessage);
      const c = m._initCall();
      c.questionId = q.id;
      c.interfaceId = call.method.interfaceId;
      c.methodId = call.method.methodId;
      const t = c._initTarget();
      if ("importedCap" in target) t.importedCap = target.importedCap;
      else {
        const pa = t._initPromisedAnswer();
        pa.questionId = target.promisedAnswer.questionId;
        const ops = pa._initTransform(target.promisedAnswer.transform.length);
        target.promisedAnswer.transform.forEach((op, i) => {
          ops.get(i).getPointerField = op.field;
        });
      }
      const payload = c._initParams();
      const params = $.placeParams(call as never, payload.content);
      payload.content = params as never;
      this.#capTable(payload);
      this.#send(m);
    } catch (e) {
      this.#questions.delete(q.id);
      return new ErrorAnswer(e as Error);
    }
    return q;
  }

  /** The descriptors of the capabilities a message carries; exports what is local. */
  #capTable(payload: Payload, exported?: number[]): void {
    const table = (
      payload.segment.message as unknown as { _capnp: { capTable?: (Client | null)[] } }
    )._capnp.capTable;
    if (!table?.length) return;
    const descs = payload._initCapTable(table.length);
    table.forEach((client, i) => {
      const d = descs.get(i);
      this.#describe(d, client, exported);
    });
  }
  #describe(d: CapDescriptor, client: Client | null, exported?: number[]): void {
    for (let c: unknown = client; ; ) {
      if (!c) {
        d.none = true;
        return;
      }
      if (c instanceof ImportClient && c.conn === this) {
        d.receiverHosted = c.id;
        return;
      }
      const pipeline = (c as { pipeline?: { answer?: unknown; transform(): Transform } }).pipeline;
      if (pipeline?.answer instanceof Question && pipeline.answer.conn === this) {
        const q = pipeline.answer;
        const transform = pipeline.transform();
        if (q.settled) {
          c = q.settled.error
            ? new ErrorClient(q.settled.error)
            : resolveCap(q.settled.content, transform);
          continue;
        }
        const ra = d._initReceiverAnswer();
        ra.questionId = q.id;
        const ops = ra._initTransform(transform.length);
        transform.forEach((op, i) => {
          ops.get(i).getPointerField = op.field;
        });
        return;
      }
      const fresh = !this.#exportIds.has(c as Client);
      const id = this.#export(c as Client);
      exported?.push(id);
      if (c instanceof PromisedCap) {
        d.senderPromise = id;
        if (fresh) this.#resolveWhenSettled(id, c);
      } else d.senderHosted = id;
      return;
    }
  }
  #export(client: Client): number {
    let id = this.#exportIds.get(client);
    if (id !== undefined) {
      const e = this.#exports.get(id);
      if (e) {
        e.refs++;
        return id;
      }
    }
    id = this.#nextExport;
    while (this.#exports.has(id)) id++;
    this.#nextExport = id + 1;
    this.#exports.set(id, { client, refs: 1 });
    this.#exportIds.set(client, id);
    return id;
  }
  /** Tells the peer what an exported promise became. */
  #resolveWhenSettled(id: number, p: PromisedCap): void {
    p.promise.then(
      (c) => {
        if (this.#closed || !this.#exports.has(id)) return;
        const m = new $.Message().initRoot(RpcMessage);
        const r = m._initResolve();
        r.promiseId = id;
        // Null as kj sends it (rpc.c++ writeDescriptor): a capability of this side whose calls
        // fail. A `none` descriptor in a Resolve makes kj abort the connection.
        this.#describe(r._initCap(), c ?? new ErrorClient(new RpcError("Called null capability.")));
        this.#send(m);
      },
      (e: Error) => {
        if (this.#closed || !this.#exports.has(id)) return;
        const m = new $.Message().initRoot(RpcMessage);
        const r = m._initResolve();
        r.promiseId = id;
        const x = r._initException();
        x.reason = e.message;
        x.type = Exception_Type.FAILED;
        this.#send(m);
      },
    );
  }
  #releaseExport(id: number, n: number): void {
    const e = this.#exports.get(id);
    if (!e) return;
    e.refs -= n;
    if (e.refs > 0) return;
    this.#exports.delete(id);
    this.#exportIds.delete(e.client);
    e.client.close();
  }

  /** Our references to an import go back to the peer. */
  releaseImport(id: number): void {
    const i = this.#imports.get(id);
    if (!i) return;
    this.#imports.delete(id);
    this.#sendRelease(id, i.refs);
  }
  #sendRelease(id: number, refs: number): void {
    if (this.#closed || refs <= 0) return;
    const m = new $.Message().initRoot(RpcMessage);
    const r = m._initRelease();
    r.id = id;
    r.referenceCount = refs;
    this.#send(m);
  }
  #import(id: number): ImportClient {
    const i = this.#imports.get(id);
    if (i) {
      i.refs++;
      return i.client;
    }
    const client = new ImportClient(this, id);
    this.#imports.set(id, { refs: 1, client });
    finalizer?.register(client, () => {
      if (this.#imports.get(id)?.client === client) this.releaseImport(id);
    });
    return client;
  }

  /** The clients a received payload's descriptors name, in its message's cap table. */
  #receiveCaps(payload: Payload): void {
    const msg = payload.segment.message;
    for (const d of payload.capTable) {
      let client: Client | null = null;
      switch (d.which()) {
        case CapDescriptor.NONE:
          break;
        case CapDescriptor.SENDER_HOSTED:
          client = this.#import(d.senderHosted);
          break;
        case CapDescriptor.SENDER_PROMISE:
          client = this.#import(d.senderPromise);
          break;
        case CapDescriptor.RECEIVER_HOSTED:
          client =
            this.#exports.get(d.receiverHosted)?.client ??
            new ErrorClient(new RpcError("unknown export"));
          break;
        case CapDescriptor.RECEIVER_ANSWER: {
          const ra = d.receiverAnswer;
          client = this.#answerClient(ra.questionId, ops(ra.transform));
          break;
        }
        default:
          client = new ErrorClient(new RpcError("unsupported capability descriptor"));
      }
      msg.addCap(client as never);
    }
  }
  #answerClient(questionId: number, transform: Transform): Client {
    const a = this.#answers.get(questionId);
    if (!a) return new ErrorClient(new RpcError(`no answer ${questionId}`));
    return new PromiseClient(a.content.then((content) => resolveCap(content, transform)));
  }

  // ---- receiving

  #handle(m: RpcMessage): void {
    this.#o.trace?.(`<- ${summarize(m)}`);
    switch (m.which()) {
      case Message_Which.CALL:
        this.#onCall(m);
        return;
      case Message_Which.RETURN:
        this.#onReturn(m);
        return;
      case Message_Which.FINISH: {
        const f = m.finish;
        const a = this.#answers.get(f.questionId);
        if (!a) return;
        a.finished = true;
        this.#answers.delete(f.questionId);
        if (f.releaseResultCaps) for (const id of a.exported) this.#releaseExport(id, 1);
        a.exported = [];
        return;
      }
      case Message_Which.RELEASE:
        this.#releaseExport(m.release.id, m.release.referenceCount);
        return;
      case Message_Which.RESOLVE: {
        // Calls keep going through the promise; the resolution's own reference is not kept.
        const r = m.resolve;
        if (r.which() === Resolve_Which.CAP) {
          const d = r.cap;
          if (d.which() === CapDescriptor.SENDER_HOSTED) this.#sendRelease(d.senderHosted, 1);
          else if (d.which() === CapDescriptor.SENDER_PROMISE)
            this.#sendRelease(d.senderPromise, 1);
        }
        return;
      }
      case Message_Which.DISEMBARGO: {
        const d = m.disembargo;
        if (d.context.which() !== Disembargo_Context.SENDER_LOOPBACK) return;
        const out = new $.Message().initRoot(RpcMessage);
        const o = out._initDisembargo();
        o.target = d.target;
        o._initContext().receiverLoopback = d.context.senderLoopback;
        this.#send(out);
        return;
      }
      case Message_Which.BOOTSTRAP: {
        const id = m.bootstrap.questionId;
        const boot = this.#o.bootstrap;
        const content = new Promise<$.Pointer | undefined>(() => {});
        const entry: AnswerEntry = { content, exported: [], finished: false };
        const out = new $.Message().initRoot(RpcMessage);
        const r = out._initReturn();
        r.answerId = id;
        if (!boot) {
          this.#answers.set(id, {
            ...entry,
            content: Promise.reject(new RpcError("no bootstrap")),
          });
          setException(r, new RpcError("this peer has no bootstrap capability"));
        } else {
          const payload = r._initResults();
          const capIndex = out.segment.message.addCap(boot as never);
          $.utils.setInterfacePointer(capIndex, payload.content);
          const settled = Promise.resolve(payload.content as $.Pointer);
          this.#answers.set(id, { ...entry, content: settled });
          this.#capTable(payload, entry.exported);
          (this.#answers.get(id) as AnswerEntry).exported = entry.exported;
        }
        this.#send(out);
        return;
      }
      case Message_Which.ABORT:
        this.close(new RpcError(m.abort.reason, "disconnected"));
        return;
      case Message_Which.UNIMPLEMENTED: {
        const u = m.unimplemented;
        if (u.which() === Message_Which.CALL) {
          const q = this.#questions.get(u.call.questionId);
          if (q) {
            this.#questions.delete(q.id);
            q.reject(new RpcError("the peer does not implement this call", "unimplemented"));
          }
        }
        return;
      }
      default: {
        const out = new $.Message().initRoot(RpcMessage);
        out.unimplemented = m;
        this.#send(out);
      }
    }
  }

  #onReturn(m: RpcMessage): void {
    const r = m.return;
    const q = this.#questions.get(r.answerId);
    if (!q) return;
    this.#questions.delete(q.id);
    let releaseCaps = false;
    switch (r.which()) {
      case Return_Which.RESULTS: {
        const payload = r.results;
        this.#receiveCaps(payload);
        q.resolve(payload.content);
        break;
      }
      case Return_Which.EXCEPTION:
        q.reject(readException(r.exception));
        releaseCaps = true;
        break;
      case Return_Which.CANCELED:
        q.reject(new RpcError("canceled", "canceled"));
        releaseCaps = true;
        break;
      default:
        q.reject(new RpcError("unsupported return (third-party or tail call)", "unimplemented"));
        releaseCaps = true;
    }
    // The results' capabilities are ours now (imports, released when their clients go).
    const out = new $.Message().initRoot(RpcMessage);
    const f = out._initFinish();
    f.questionId = q.id;
    f.releaseResultCaps = releaseCaps;
    try {
      this.#send(out);
    } catch {
      // closed
    }
  }

  #onCall(m: RpcMessage): void {
    const c = m.call;
    const id = c.questionId;
    let resolveContent!: (p: $.Pointer | undefined) => void;
    let rejectContent!: (e: Error) => void;
    const content = new Promise<$.Pointer | undefined>((res, rej) => {
      resolveContent = res;
      rejectContent = rej;
    });
    /** Set early (setPipeline): pipelined calls resolve against the results being built. */
    const resolvePipeline = (results: Struct | undefined) => {
      if (results) resolveContent(results as unknown as $.Pointer);
    };
    content.catch(() => {});
    const entry: AnswerEntry = { content, exported: [], finished: false };
    this.#answers.set(id, entry);

    const fail = (e: Error) => {
      rejectContent(e);
      const out = new $.Message().initRoot(RpcMessage);
      const r = out._initReturn();
      r.answerId = id;
      setException(r, e);
      try {
        this.#send(out);
      } catch {
        // closed
      }
    };
    let target: Client | Promise<Client>;
    const t = c.target;
    if (t.which() === MessageTarget.IMPORTED_CAP) {
      const e = this.#exports.get(t.importedCap);
      if (!e) {
        fail(new RpcError(`unknown export ${t.importedCap}`));
        return;
      }
      target = e.client;
    } else {
      const pa = t.promisedAnswer;
      const a = this.#answerClient(pa.questionId, ops(pa.transform));
      // Resolved first, so a local server's method runs here (setPipeline); calls on one answer
      // still run in the order they came, as each waits for the same promise.
      target = a instanceof PromiseClient ? a.settled : a;
    }
    const iface = $.Registry.lookup(c.interfaceId) as { methods: AnyCall["method"][] } | undefined;
    const method = iface?.methods[c.methodId];
    if (!method) {
      fail(
        new RpcError(
          `method ${c.methodId} of interface 0x${c.interfaceId.toString(16)} is not implemented here`,
          "unimplemented",
        ),
      );
      return;
    }
    let params: Struct;
    try {
      this.#receiveCaps(c.params);
      params = $.utils.getAs(method.ParamsClass as never, c.params.content) as Struct;
    } catch (e) {
      fail(e as Error);
      return;
    }
    const dispatch = (target: Client): Promise<Struct> => {
      const server = target as unknown as {
        methods?: { impl?: (p: Struct, r: Struct) => Promise<void> }[];
        target?: unknown;
      };
      const impl = server instanceof $.Server ? server.methods?.[c.methodId]?.impl : undefined;
      if (impl) {
        // A local server's method, run here so that it can set the pipeline early.
        const results = new $.Message().initRoot(method.ResultsClass as never) as Struct;
        (results as unknown as Record<symbol, () => void>)[SET_PIPELINE] = () =>
          resolvePipeline(results);
        return Promise.resolve()
          .then(() => impl.call(server.target, params, results))
          .then(() => results);
      }
      return target.call({ method, params } as AnyCall).struct();
    };
    const done =
      target instanceof Promise
        ? target.then(dispatch)
        : Promise.resolve().then(() => dispatch(target));
    done.then(
      (results: Struct) => {
        const out = new $.Message().initRoot(RpcMessage);
        const r = out._initReturn();
        r.answerId = id;
        r.releaseParamCaps = false;
        const payload = r._initResults();
        payload.content = results as never;
        this.#capTable(payload, entry.exported);
        resolveContent(payload.content);
        try {
          this.#send(out);
        } catch {
          return;
        }
        // Finished before we returned, with the caps not wanted: release them now.
        if (entry.finished) for (const x of entry.exported.splice(0)) this.#releaseExport(x, 1);
      },
      (e: unknown) => fail(e instanceof Error ? e : new RpcError(String(e))),
    );
  }
}

const KINDS = [
  "unimplemented",
  "abort",
  "call",
  "return",
  "finish",
  "resolve",
  "release",
  "obsoleteSave",
  "bootstrap",
  "obsoleteDelete",
  "provide",
  "accept",
  "join",
  "disembargo",
];
function summarize(m: RpcMessage): string {
  const kind = KINDS[m.which()] ?? String(m.which());
  try {
    if (m.which() === Message_Which.CALL)
      return `call q=${m.call.questionId} 0x${m.call.interfaceId.toString(16)}.${m.call.methodId}`;
    if (m.which() === Message_Which.RETURN) {
      const r = m.return;
      return `return a=${r.answerId}${r.which() === Return_Which.EXCEPTION ? ` exception: ${r.exception.reason}` : ""}`;
    }
    if (m.which() === Message_Which.ABORT) return `abort: ${m.abort.reason}`;
  } catch {
    // partial message
  }
  return kind;
}
function ops(list: $.List<PromisedAnswer_Op>): Transform {
  const t: Transform = [];
  for (let i = 0; i < list.length; i++) {
    const op = list.get(i);
    if (op.which() === PromisedAnswer_Op.GET_POINTER_FIELD) t.push({ field: op.getPointerField });
  }
  return t;
}
function readException(x: RpcMessage["return"]["exception"]): RpcError {
  const details = new Map<bigint, Uint8Array>();
  try {
    for (const d of x.details) details.set(d.detailId, d.data.toUint8Array().slice());
  } catch {
    // an older peer: no details
  }
  return new RpcError(x.reason, exceptionType(x.type), details);
}
function setException(r: RpcMessage["return"], e: Error) {
  const x = r._initException();
  const details = (e as RpcError).details;
  if (details?.size) {
    const list = x._initDetails(details.size);
    [...details].forEach(([id, data], i) => {
      list.get(i).detailId = id;
      list.get(i)._initData(data.length).copyBuffer(data);
    });
  }
  x.reason = e.message || String(e);
  x.type =
    (e as RpcError).type === "disconnected"
      ? Exception_Type.DISCONNECTED
      : (e as RpcError).type === "unimplemented"
        ? Exception_Type.UNIMPLEMENTED
        : (e as RpcError).type === "overloaded"
          ? Exception_Type.OVERLOADED
          : Exception_Type.FAILED;
}
function exceptionType(t: number): string {
  return t === Exception_Type.DISCONNECTED
    ? "disconnected"
    : t === Exception_Type.UNIMPLEMENTED
      ? "unimplemented"
      : t === Exception_Type.OVERLOADED
        ? "overloaded"
        : "failed";
}
