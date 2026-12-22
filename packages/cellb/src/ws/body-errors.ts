/**
 * workerd's Body methods (`text()`, `json()`, `arrayBuffer()`, `bytes()`, `blob()`,
 * `formData()`) reject with the error the body's stream fails with: a JS stream's own, or a
 * Fetcher's answer whose request's signal aborted (workers-fetch.ts, `abortableBody`), as Node's
 * do. Chromium's reject with `TypeError: Failed to fetch` whatever the stream's error. On such a
 * host the methods of Worker code's Request and Response read the stream here, then hand what it
 * held to the host's method, which decodes and parses it as before. So they do on any host for a
 * stream Worker code gave as the body, whose values workerd reads as bytes if they are an
 * ArrayBuffer or a view of one, and refuses otherwise (body-chunks.ts), where the host's take a
 * Uint8Array alone.
 */

import { isWorkerStream, readBytes } from "./body-chunks.js";
import { hostGet } from "./fetch-text.js";

const HostResponse = globalThis.Response;

/** Whether the host's Body methods hide a stream's error: until the probe answers, they are taken to. */
let hides: boolean | undefined;
{
  const probe = new Error("probe");
  new HostResponse(
    new ReadableStream({
      start(c) {
        c.error(probe);
      },
    }),
  )
    .arrayBuffer()
    .then(
      () => {
        hides = true;
      },
      (e: unknown) => {
        hides = e !== probe;
      },
    );
}

const METHODS = ["arrayBuffer", "blob", "bytes", "formData", "json", "text"];

type BodyMethod = (this: Request | Response) => Promise<unknown>;

/**
 * `proto`'s Body methods (a Request's or a Response's prototype) as workerd's: on a host that hides
 * a stream's error, they read the stream themselves. A body that is null, used or locked is the
 * host method's, as are its decoding, its parsing and a Blob's type (the body's `Content-Type`).
 */
export function bodyErrorsAsWorkerd(proto: object): void {
  for (const name of METHODS) {
    const at = Object.getOwnPropertyDescriptor(HostResponse.prototype, name);
    const host = at?.value as BodyMethod | undefined;
    const inherited = (proto as Record<string, unknown>)[name] as BodyMethod | undefined;
    if (!at || typeof host !== "function" || typeof inherited !== "function") continue;
    const method = {
      async [name](this: Request | Response): Promise<unknown> {
        // (Firefox's Request has no `body`)
        const body = this.body as ReadableStream | null | undefined;
        const given = isWorkerStream(body);
        if ((hides === false && !given) || !body || body.locked || this.bodyUsed)
          return inherited.call(this);
        const reader = body.getReader();
        const chunks: unknown[] = [];
        for (;;) {
          // rejects with the stream's error, as workerd's read does
          const { done, value } = await reader.read();
          if (done) break;
          if (!given) chunks.push(value);
          else
            try {
              chunks.push(readBytes(value));
            } catch (e) {
              // workerd cancels the stream with its error (AllReader).
              void reader.cancel(e).catch(() => {});
              throw e;
            }
        }
        const type = hostGet(this.headers, "content-type");
        const held = new ReadableStream({
          start(c) {
            for (const chunk of chunks) c.enqueue(chunk);
            c.close();
          },
        });
        return host.call(
          new HostResponse(held, type === null ? undefined : { headers: { "content-type": type } }),
        );
      },
    }[name];
    Object.defineProperty(proto, name, { ...at, value: method });
  }
}
