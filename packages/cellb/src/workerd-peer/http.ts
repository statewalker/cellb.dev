/**
 * HTTP over Cap'n Proto as kj speaks it (`capnp/compat/http-over-capnp.capnp`), both ways:
 * `fetchVia` sends a Request to a peer's `HttpService` and builds the Response from the
 * `startResponse` call the peer makes back; `httpService` answers a peer's requests with a
 * fetch handler. Bodies stream through `ByteStream` capabilities, one `write` at a time
 * (kj's flow control).
 */

import { bodyLength, noteBodyLength } from "../ws/body-length.js";
import { cellSocket } from "../ws/cell-socket.js";
import { byteEntries, hostReasonBytes, utf8Bytes, utf8Text } from "../ws/fetch-text.js";
import { CellsResponse, type CfWebSocket, WebSocketPair } from "../ws/server.js";
import { hostResponse, presentResponse, wireReason, withStatusText } from "../ws/workers-fetch.js";
import { setPipeline } from "./rpc.js";
import { ByteStream$Client, ByteStream$Server } from "./schema/capnp/compat/byte-stream.js";
import {
  type HttpHeader,
  HttpHeader_Common_Which,
  HttpHeader_Which,
  HttpMethod,
  type HttpRequest,
  HttpRequest_BodySize_Which,
  type HttpResponse,
  HttpResponse_BodySize_Which,
  HttpService_ClientRequestContext$Client,
  HttpService_ClientRequestContext$Server,
  type HttpService$Client,
  HttpService$Server,
  WebSocket$Client,
  WebSocket$Server,
} from "./schema/capnp/compat/http-over-capnp.js";

/** `CommonHeaderName` by number ($commonText). */
const COMMON_HEADERS = [
  "",
  "accept-charset",
  "accept-encoding",
  "accept-language",
  "accept-ranges",
  "accept",
  "access-control-allow-origin",
  "age",
  "allow",
  "authorization",
  "cache-control",
  "content-disposition",
  "content-encoding",
  "content-language",
  "content-length",
  "content-location",
  "content-range",
  "content-type",
  "cookie",
  "date",
  "etag",
  "expect",
  "expires",
  "from",
  "host",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-range",
  "if-unmodified-since",
  "last-modified",
  "link",
  "location",
  "max-forwards",
  "proxy-authenticate",
  "proxy-authorization",
  "range",
  "referer",
  "refresh",
  "retry-after",
  "server",
  "set-cookie",
  "strict-transport-security",
  "transfer-encoding",
  "user-agent",
  "vary",
  "via",
  "www-authenticate",
];
const COMMON_INDEX = new Map(COMMON_HEADERS.map((h, i) => [h, i] as const));
/** `CommonHeaderValue` by number. */
const COMMON_VALUES = ["", "gzip, deflate"];
/** `HttpMethod` by number. */
const METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "DELETE",
  "PATCH",
  "PURGE",
  "OPTIONS",
  "TRACE",
  "COPY",
  "LOCK",
  "MKCOL",
  "MOVE",
  "PROPFIND",
  "PROPPATCH",
  "SEARCH",
  "UNLOCK",
  "ACL",
  "REPORT",
  "MKACTIVITY",
  "CHECKOUT",
  "MERGE",
  "M-SEARCH",
  "NOTIFY",
  "SUBSCRIBE",
  "UNSUBSCRIBE",
  "QUERY",
  "BAN",
];
/** Hop-by-hop headers do not cross (kj sets its own framing). */
const HOP = new Set(["connection", "keep-alive", "transfer-encoding", "te", "upgrade"]);

function writeHeaders(list: { get(i: number): HttpHeader }, entries: [string, string][]) {
  entries.forEach(([name, value], i) => {
    const h = list.get(i);
    const common = COMMON_INDEX.get(name);
    if (common) {
      const c = h._initCommon();
      c.name = common as never;
      c.value = value;
    } else {
      const u = h._initUncommon();
      u.name = name;
      u.value = value;
    }
  });
}
/**
 * A peer's headers as a host Headers holds them: capnp's Text is the UTF-8 kj sends, a host
 * Headers holds it one character per byte (fetch-text.ts, statewalker/cellb.dev#530).
 */
function readHeaders(list: { length: number; get(i: number): HttpHeader }): Headers {
  const out = new Headers();
  for (let i = 0; i < list.length; i++) {
    const h = list.get(i);
    try {
      if (h.which() === HttpHeader_Which.COMMON) {
        const c = h.common;
        const name = COMMON_HEADERS[c.name as number];
        const value =
          c.which() === HttpHeader_Common_Which.COMMON_VALUE
            ? COMMON_VALUES[c.commonValue as number]
            : c.value;
        if (name) out.append(name, utf8Bytes(value));
      } else out.append(h.uncommon.name, utf8Bytes(h.uncommon.value));
    } catch {
      // a header the Fetch API refuses: dropped
    }
  }
  return out;
}
/**
 * The headers to send (iteration yields each Set-Cookie on its own), as capnp's Text: the text
 * whose UTF-8 the host holds.
 */
const sendable = (headers: Headers, upgrade = false): [string, string][] => {
  const out: [string, string][] = [];
  // kj tells a WebSocket request by its Upgrade header.
  for (const [k, v] of byteEntries(headers))
    if (!HOP.has(k) || (upgrade && (k === "upgrade" || k === "connection")))
      out.push([k, utf8Text(v)]);
  return out;
};
const isUpgrade = (h: Headers) => h.get("upgrade")?.toLowerCase() === "websocket";
const closeCode = (c: number) => (c >= 1000 && c !== 1005 && c !== 1006 ? c : 1000);
interface LocalSocket {
  send(d: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(t: string, f: (e: Event) => void): void;
}

/** Sends a local socket's messages and close to a peer's WebSocket, in order. */
function forward(local: LocalSocket, remote: WebSocket$Client): void {
  let chain: Promise<unknown> = Promise.resolve();
  const queue = (f: () => Promise<unknown>) => {
    chain = chain.then(f, f);
  };
  local.addEventListener("message", (e) => {
    const d = (e as MessageEvent).data;
    if (typeof d === "string")
      queue(() =>
        remote
          .sendText((p) => {
            p.text = d;
          })
          .promise(),
      );
    else {
      const b = d instanceof Uint8Array ? d : new Uint8Array(d as ArrayBuffer);
      queue(() =>
        remote
          .sendData((p) => {
            p._initData(b.length).copyBuffer(b);
          })
          .promise(),
      );
    }
  });
  local.addEventListener("close", (e) => {
    const c = e as CloseEvent;
    queue(() =>
      remote
        .close((p) => {
          p.code = closeCode(c.code);
          p.reason = c.reason ?? "";
        })
        .promise(),
    );
  });
}
/** A WebSocket capability delivering the peer's messages to a local socket. */
function deliverTo(local: LocalSocket): WebSocket$Server {
  return new WebSocket$Server({
    async sendText(params) {
      local.send(params.text);
    },
    async sendData(params) {
      local.send(params.data.toUint8Array().slice());
    },
    async close(params) {
      local.close(closeCode(params.code), params.reason);
    },
  });
}

/** A ByteStream this side hosts, feeding a ReadableStream (with kj's substreams). */
export function byteStreamInto(): {
  stream: ReadableStream<Uint8Array>;
  server: ByteStream$Server;
} {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let open = true;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      open = false;
    },
  });
  const end = () => {
    if (open) controller.close();
    open = false;
  };
  const server = new ByteStream$Server({
    async write(params) {
      if (open) controller.enqueue(params.bytes.toUint8Array().slice());
    },
    async end() {
      end();
    },
    async getSubstream(params, results) {
      // A substream writes into the same body; its end tells the callback, not the body.
      const callback = params.callback;
      let count = 0n;
      const sub = new ByteStream$Server({
        async write(p) {
          const b = p.bytes.toUint8Array();
          count += BigInt(b.length);
          if (open) controller.enqueue(b.slice());
        },
        async end() {
          try {
            await callback
              .ended((c) => {
                c.byteCount = count;
              })
              .promise();
          } finally {
            // Dropped once told: kj's callback owns the pump's source until it goes, so the
            // original stream's writer (a path-shortened pump) finishes only then.
            (callback as unknown as { client?: { close?(): void } }).client?.close?.();
          }
        },
        async getSubstream() {
          throw new Error("nested substreams are not supported");
        },
        async startTls() {
          throw new Error("startTls is not supported");
        },
      });
      results.substream = new ByteStream$Client(sub);
    },
    async startTls() {
      throw new Error("startTls is not supported");
    },
  });
  return { stream, server };
}

/** Writes a body to a peer's ByteStream, one chunk at a time, then ends it. */
async function pump(body: ReadableStream<Uint8Array> | null, to: ByteStream$Client) {
  if (body) {
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length)
        await to
          .write((p) => {
            p._initBytes(value.length).copyBuffer(value);
          })
          .promise();
    }
  }
  await to.end().promise();
}

/** Sends `req` to a peer's HttpService; the Response streams back as the peer writes it. */
export function fetchVia(http: HttpService$Client, req: Request): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    let answered = false;
    const context = new HttpService_ClientRequestContext$Server({
      async startResponse(params, results) {
        const r = params.response;
        const headers = readHeaders(r.headers);
        const fixed =
          r.bodySize.which() === HttpResponse_BodySize_Which.FIXED ? r.bodySize.fixed : undefined;
        const empty = fixed === 0n;
        const nullBody = [101, 204, 205, 304].includes(r.statusCode);
        const { stream, server } = byteStreamInto();
        results.body = new ByteStream$Client(server);
        answered = true;
        const res = new Response(nullBody ? null : empty ? "" : stream, {
          status: r.statusCode,
          statusText: hostReasonBytes(utf8Bytes(r.statusText)),
          headers,
        });
        // The length the peer announced: a server here frames the body with it (body-length.ts).
        if (fixed !== undefined) noteBodyLength(res.body, Number(fixed));
        // Its status text the reason phrase the peer sent, an empty one too (a workerd peer
        // sends one for every response, statewalker/cellb.dev#274).
        resolve(withStatusText(presentResponse(res), r.statusText));
      },
      async startWebSocket(params, results) {
        // The peer accepted the upgrade: a WebSocketPair whose server end is bridged to the
        // peer's socket; the caller gets the 101 with the other end.
        const pair = new WebSocketPair();
        const [client, server] = [pair[0], pair[1]];
        server.accept();
        forward(server as unknown as LocalSocket, params.upSocket);
        results.downSocket = new WebSocket$Client(deliverTo(server as unknown as LocalSocket));
        answered = true;
        const protocol = readHeaders(params.headers).get("sec-websocket-protocol");
        resolve(
          new CellsResponse(null, {
            status: 101,
            webSocket: client,
            headers: protocol ? { "Sec-WebSocket-Protocol": protocol } : {},
          }) as Response,
        );
      },
    });
    const length = req.headers.get("content-length");
    const hasBody = req.body !== null && req.method !== "GET" && req.method !== "HEAD";
    const call = http.request((p) => {
      const r = p._initRequest();
      const m = METHODS.indexOf(req.method.toUpperCase());
      if (m >= 0) r.method = m as never;
      else {
        r.method = HttpMethod.OTHER as never;
        r.methodName = req.method;
      }
      r.url = req.url;
      const headers = sendable(req.headers, isUpgrade(req.headers));
      writeHeaders(r._initHeaders(headers.length), headers);
      if (!hasBody) r.bodySize.fixed = 0n;
      else if (length !== null) r.bodySize.fixed = BigInt(length);
      else r.bodySize.unknown = true;
      p.context = new HttpService_ClientRequestContext$Client(context);
    });
    if (hasBody) pump(req.body, call.getRequestBody()).catch(reject);
    call.promise().then(
      () => {
        if (!answered) reject(new Error("the peer sent no response"));
      },
      (e) => {
        if (!answered) reject(e);
      },
    );
  });
}

/**
 * An HttpService answering a peer's requests with `handler`. The request body streams from the
 * ByteStream returned to the peer; the response goes through the peer's context.
 */
export function httpService(handler: (req: Request) => Promise<Response>): HttpService$Server {
  return new HttpService$Server({
    async request(params, results) {
      const r: HttpRequest = params.request;
      const context = params.context;
      const method = r.method === HttpMethod.OTHER ? r.methodName : METHODS[r.method as number];
      const headers = readHeaders(r.headers);
      const empty =
        r.bodySize.which() === HttpRequest_BodySize_Which.FIXED && r.bodySize.fixed === 0n;
      const hasBody = !empty && method !== "GET" && method !== "HEAD";
      const { stream, server } = byteStreamInto();
      results.requestBody = new ByteStream$Client(server);
      // The caller streams the body into requestBody while this call runs (kj's setPipeline).
      setPipeline(results);
      const req = new Request(r.url, {
        method,
        headers,
        body: hasBody ? stream : undefined,
        duplex: hasBody ? "half" : undefined,
      } as RequestInit);
      // The response is sent while this call's return waits for the body (kj's order).
      // The bytes of the answer, which go out as text (capnp's UTF-8).
      const res = hostResponse(await handler(req));
      const ws = (res as Response & { webSocket?: CfWebSocket | null }).webSocket;
      if (res.status === 101 && ws) {
        // The object accepted the upgrade: its end of the pair is bridged to the peer's socket.
        const cell = cellSocket(
          res as Response & { webSocket: CfWebSocket },
          req.headers.get("sec-websocket-protocol") ?? undefined,
        );
        await new Promise<void>((ok, fail) => {
          cell.addEventListener("open", () => ok());
          cell.addEventListener("error", () => fail(new Error("the object's WebSocket failed")));
        });
        const protocol = res.headers.get("sec-websocket-protocol");
        const start = context.startWebSocket((p) => {
          const h: [string, string][] = protocol ? [["sec-websocket-protocol", protocol]] : [];
          writeHeaders(p._initHeaders(h.length), h);
          p.upSocket = new WebSocket$Client(deliverTo(cell as unknown as LocalSocket));
        });
        forward(cell as unknown as LocalSocket, start.getDownSocket());
        // The request lasts as long as the socket.
        await new Promise<void>((done) => cell.addEventListener("close", () => done()));
        return;
      }
      const out = sendable(res.headers);
      // The body's length where it is known, as workerd's `Response::send` gives it
      // (`tryGetLength`), not the Worker's Content-Length.
      const length = bodyLength(res.body);
      const start = context.startResponse((p) => {
        const resp: HttpResponse = p._initResponse();
        resp.statusCode = res.status;
        // Its reason phrase, as workerd sends one (statewalker/cellb.dev#274).
        const reason = wireReason(res);
        if (reason) resp.statusText = utf8Text(reason);
        writeHeaders(resp._initHeaders(out.length), out);
        if (length !== undefined && length >= 0) resp.bodySize.fixed = BigInt(length);
        else resp.bodySize.unknown = true;
      });
      if (res.body === null) {
        await start.promise();
        return;
      }
      await pump(res.body, start.getBody());
    },
    async startRequest() {
      throw new Error("startRequest is not supported; use request");
    },
    async connect() {
      throw new Error("connect is not supported");
    },
  });
}
