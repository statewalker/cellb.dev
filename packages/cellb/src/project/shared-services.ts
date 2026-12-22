/**
 * The services the threads of one project share, kept by one of them and reached by the others
 * over an HTTP link: R2's engine with its store, and the Cache API's service. A multithreaded
 * workerd keeps its local `bucket` and cache services on its coordinator thread, "so concurrent
 * worker threads never race on disk expiry/rename/unlink" (server/config.rs `cluster_services`);
 * `startProjectShards` keeps them on its main thread (statewalker/cellb.dev#540, #565).
 *
 *   keeper:  serveHandlerOverPort(port, sharedServicesHandler({ r2, cache }))
 *   others:  loadNodeProject(dir, { sharedServices: sharedServicesOver(link.send) })
 *
 * The link carries the engine's own requests and answers (`/r2/<bucket>`), and the cache's calls
 * (`/cache/<entry>`): a match's answer as its head (`HTTP/1.1 <status> <text>` and its headers,
 * as an entry's file keeps them) after its length, then its body.
 */
import {
  type CacheAnswer,
  type CacheMatchRequest,
  type CacheService,
  parseHead,
  type ResponseHead,
  recordHead,
} from "../bindings/cache-directory.js";
import type { Send } from "../transport/cells-link.js";

/** What the binding asks of R2's engine: a call for bucket `name` (r2-workerd.ts `WorkerdR2`). */
export interface R2EngineCalls {
  call(
    name: string,
    request: { method: string; headers: Headers; body: ReadableStream<Uint8Array> | null },
  ): Promise<Response>;
}

/** The services a project's runtime takes from the thread that keeps them (`ProjectHost`). */
export interface SharedServices {
  /** R2's engine, every bucket's: its store is the keeper's. */
  r2?: R2EngineCalls;
  /** The Cache API's service. */
  cache?: CacheService;
}

const ENTRY = /^(?:default|[0-9a-f]{64})\/[0-9a-f]{64}$/;
/** The headers that carry a match's request, by its field. */
const MATCH = {
  range: "x-cellb-range",
  ifNoneMatch: "x-cellb-if-none-match",
  ifModifiedSince: "x-cellb-if-modified-since",
} as const;

/** A head as an entry's file keeps it, without its expiry line and its blank line. */
function headBytes(head: ResponseHead): Uint8Array {
  const record = recordHead(0n, head);
  return record.subarray(record.indexOf(10) + 1, record.length - 4);
}

/** The keeper's side: the link's requests answered by `services`. */
export function sharedServicesHandler(services: SharedServices): Send {
  return async (req) => {
    const url = new URL(req.url);
    try {
      if (url.pathname.startsWith("/r2/") && services.r2) {
        const bucket = decodeURIComponent(url.pathname.slice("/r2/".length));
        return await services.r2.call(bucket, {
          method: req.method,
          headers: req.headers,
          body: req.body,
        });
      }
      const entry = url.pathname.slice("/cache/".length);
      if (url.pathname.startsWith("/cache/") && services.cache && ENTRY.test(entry))
        return await cacheCall(services.cache, entry, req);
      return new Response("no such service", { status: 404 });
    } catch (e) {
      return new Response(String((e as Error)?.message ?? e), {
        status: 500,
        headers: { "x-cellb-error": "1" },
      });
    }
  };
}

async function cacheCall(cache: CacheService, entry: string, req: Request): Promise<Response> {
  switch (req.method) {
    case "GET": {
      const match: CacheMatchRequest = {};
      for (const [field, header] of Object.entries(MATCH) as [keyof CacheMatchRequest, string][]) {
        const v = req.headers.get(header);
        if (v !== null) match[field] = v;
      }
      const answer = await cache.get(entry, match);
      if (!answer) return new Response(null, { status: 404 });
      const head = headBytes(answer);
      const length = new Uint8Array(4);
      new DataView(length.buffer).setUint32(0, head.length);
      const body = answer.body;
      const reader = body?.getReader();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(length);
            if (head.length) c.enqueue(head);
            if (!reader) c.close();
          },
          async pull(c) {
            if (!reader) return;
            const r = await reader.read();
            if (r.done) c.close();
            else c.enqueue(r.value);
          },
          async cancel(reason) {
            await reader?.cancel(reason);
          },
        }),
        { headers: { "x-cellb-body": body ? "1" : "0" } },
      );
    }
    case "PUT": {
      const payload = req.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() });
      const status = await cache.put(
        entry,
        payload as unknown as AsyncIterable<Uint8Array>,
        req.headers.get("x-cellb-authorization") === "1",
      );
      return new Response(null, { status });
    }
    case "DELETE": {
      // "" for an outcome the cache does not know.
      const had = await cache.purge(entry);
      return new Response(had === undefined ? "" : had ? "1" : "0");
    }
  }
  return new Response("method", { status: 405 });
}

/** A stream of `chunks`, read as it is pulled. */
function streamOf(chunks: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const it = chunks[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      const r = await it.next();
      if (r.done) c.close();
      else c.enqueue(r.value);
    },
    async cancel() {
      await it.return?.();
    },
  });
}

/** An answer the keeper refused with an error: thrown here as there. */
async function failed(r: Response): Promise<Error> {
  return new Error(r.headers.get("x-cellb-error") ? await r.text() : `${r.status} ${r.statusText}`);
}

/** A match's answer: its head (after its length), then its body, from the link's body. */
async function answerOf(r: Response): Promise<CacheAnswer> {
  const reader = (r.body as ReadableStream<Uint8Array>).getReader();
  let buf = new Uint8Array(0);
  const need = async (n: number) => {
    while (buf.length < n) {
      const c = await reader.read();
      if (c.done) throw new Error("Cache: the service's answer ended early");
      const joined = new Uint8Array(buf.length + c.value.length);
      joined.set(buf);
      joined.set(c.value, buf.length);
      buf = joined;
    }
  };
  await need(4);
  const length = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0);
  await need(4 + length);
  const head = parseHead(buf.slice(4, 4 + length));
  if (!head) throw new Error("Cache: the service's answer has no head");
  let rest: Uint8Array | undefined = buf.slice(4 + length);
  const body =
    r.headers.get("x-cellb-body") === "1"
      ? new ReadableStream<Uint8Array>({
          async pull(c) {
            if (rest?.length) {
              c.enqueue(rest);
              rest = undefined;
              return;
            }
            const next = await reader.read();
            if (next.done) c.close();
            else c.enqueue(next.value);
          },
          cancel: (reason) => reader.cancel(reason),
        })
      : null;
  if (!body) await reader.cancel();
  return { ...head, body };
}

/** The other threads' side: the services the keeper answers on the link `send`. */
export function sharedServicesOver(send: Send): Required<SharedServices> {
  const cacheUrl = (entry: string) => `http://shared/cache/${entry}`;
  return {
    r2: {
      call: (bucket, request) =>
        send(
          new Request(`http://shared/r2/${encodeURIComponent(bucket)}`, {
            method: request.method,
            headers: request.headers,
            body: request.body,
            duplex: "half",
          } as RequestInit),
        ),
    },
    cache: {
      async get(entry, request = {}) {
        const headers = new Headers();
        for (const [field, header] of Object.entries(MATCH) as [
          keyof CacheMatchRequest,
          string,
        ][]) {
          const v = request[field];
          if (v !== undefined) headers.set(header, v);
        }
        const r = await send(new Request(cacheUrl(entry), { headers }));
        if (r.status === 404) {
          await r.body?.cancel();
          return undefined;
        }
        if (r.status !== 200) throw await failed(r);
        return answerOf(r);
      },
      async put(entry, payload, authorization = false) {
        const r = await send(
          new Request(cacheUrl(entry), {
            method: "PUT",
            headers: authorization ? { "x-cellb-authorization": "1" } : {},
            body: streamOf(payload),
            duplex: "half",
          } as RequestInit),
        );
        // A 500 the cache answered (an outcome it does not know), not a failure of the call.
        const unknown = r.status === 500 && !r.headers.get("x-cellb-error");
        if (r.status === 204 || r.status === 400 || r.status === 413 || unknown) {
          await r.body?.cancel();
          return r.status;
        }
        throw await failed(r);
      },
      async purge(entry) {
        const r = await send(new Request(cacheUrl(entry), { method: "DELETE" }));
        if (r.status !== 200) throw await failed(r);
        const had = await r.text();
        return had === "" ? undefined : had === "1";
      },
    },
  };
}
