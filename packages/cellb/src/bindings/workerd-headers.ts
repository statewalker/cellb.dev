/**
 * Headers and status texts as workerd carries them between a binding and the service it calls.
 * There a value is bytes (kj::HttpHeaders): the UTF-8 of the text the C++ binding or the service's
 * JS set, and workerd's Headers and Response give JS that text back. So a KV value's metadata, or a
 * status text the KV service builds from a request, may hold any character. CellB keeps them as a
 * host's Headers and Response hold bytes, one character per byte (src/ws/fetch-text.ts, which Worker
 * code's own Headers, Request and Response use too).
 *
 * A binding's port writes and reads the bytes as workerd's C++ binding does (`utf8Bytes`,
 * `utf8Text`), and the service's JS sees them as workerd's JS would, through `serviceRequest` and
 * `ServiceResponse`.
 */
import { noteInitLength } from "../ws/body-length.js";
import { checkStatusText, hostHeadersOf, presentHeaders, utf8Bytes } from "../ws/fetch-text.js";

export { utf8Bytes, utf8Text } from "../ws/fetch-text.js";

/** The request a binding sent, as workerd hands it to the service's JS: with workerd's Headers. */
export function serviceRequest(request: Request): Request {
  return Object.defineProperty(request, "headers", { value: presentHeaders(request.headers) });
}

/**
 * workerd's Response, as a service's JS constructs it: its headers and status text carried as
 * their UTF-8, the status text refused only for a control character other than a tab. The
 * binding's port reads the bytes (`statusText` gives them, as its headers do). Its body keeps
 * the length it was made with: workerd sends the answer with it, and the binding's stream (a KV
 * value's, `get(key, "stream")`) knows it (kv.c++'s `tryGetLength`; statewalker/cellb.dev#548).
 */
export class ServiceResponse extends Response {
  readonly #statusText: string | undefined;

  constructor(body?: BodyInit | null, init?: ResponseInit) {
    const statusText =
      init?.statusText === undefined ? undefined : checkStatusText(String(init.statusText));
    super(
      body,
      init && {
        ...init,
        statusText: undefined,
        headers: init.headers === undefined ? undefined : hostHeadersOf(init.headers),
      },
    );
    this.#statusText = statusText === undefined ? undefined : utf8Bytes(statusText);
    noteInitLength(this.body, body);
  }

  override get statusText(): string {
    return this.#statusText ?? super.statusText;
  }
}
