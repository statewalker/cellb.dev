/**
 * workerd's `navigator` (src/per_isolate/navigator.ts, api/global-scope.h's Navigator), which
 * Worker code gets in place of the realm's (Node's says `Node.js/22`, a browser's its own): from
 * compatibility date 2022-03-21 (`global_navigator`), with `language` and `languages` from
 * 2025-05-19 (`enable_navigator_language`); `navigatorFlagsOf` (wrangler.ts) reads them.
 * Libraries tell the runtime by it: hono's `getRuntimeKey()` says `workerd` for a `userAgent` of
 * `Cloudflare-Workers`, and its `env()` then reads the bindings rather than `process.env`.
 *
 * As workerd's: a constructor nothing constructs, `sendBeacon()` on the prototype, and each
 * attribute a read-only own property of the instance, in workerd's order (`languages` an accessor
 * that gives a new array each time, as workerd's TypeScript navigator has it).
 */

const ILLEGAL_INVOCATION =
  "Illegal invocation: function called with incorrect `this` reference. " +
  "See https://developers.cloudflare.com/workers/observability/errors/" +
  "#illegal-invocation-errors for details.";

/** Sends a beacon: a POST of `body` to `url` the current event waits for. */
export type BeaconSender = (url: string, body?: unknown) => boolean;

const beacons = new WeakMap<object, BeaconSender>();

/** workerd's `Navigator`: called or constructed, it throws. */
export function Navigator(): never {
  throw new TypeError("Illegal constructor");
}
// Named explicitly: a host that bundles CellB with a minifier (a site's Vite build) renames the
// function, and Worker code reads `navigator.constructor.name` (test/p274-navigator-minified).
Object.defineProperty(Navigator, "name", { value: "Navigator" });

const prototype = {
  // Rest parameters: workerd's `sendBeacon.length` is 0, and a missing `url` is told apart.
  sendBeacon(this: unknown, ...args: unknown[]): boolean {
    const send = typeof this === "object" && this !== null ? beacons.get(this) : undefined;
    if (!send) throw new TypeError(ILLEGAL_INVOCATION);
    if (args.length === 0)
      throw new TypeError(
        "Failed to execute 'sendBeacon' on 'Navigator': parameter 1 is not of type 'string'.",
      );
    const [url, body] = args;
    if (typeof url === "symbol" || typeof body === "symbol")
      throw new TypeError("Cannot convert a Symbol value to a string");
    return send(String(url), body);
  },
};
Object.defineProperties(prototype, {
  constructor: { value: Navigator, writable: true, enumerable: false, configurable: true },
  [Symbol.toStringTag]: {
    value: "Navigator",
    writable: true,
    enumerable: false,
    configurable: true,
  },
});
Navigator.prototype = prototype;

const languages = Object.getOwnPropertyDescriptor(
  {
    get languages(): string[] {
      return ["en"];
    },
  },
  "languages",
) as PropertyDescriptor;

/** A navigator as workerd's, whose `sendBeacon()` calls `send` (none: it sends nothing). */
export function workersNavigator(opts: { language: boolean; send?: BeaconSender }): object {
  const navigator = Object.create(prototype) as object;
  beacons.set(navigator, opts.send ?? (() => false));
  const attribute = (name: string, value: unknown) =>
    Object.defineProperty(navigator, name, {
      value,
      writable: false,
      enumerable: true,
      configurable: true,
    });
  if (opts.language) {
    Object.defineProperty(navigator, "languages", languages);
    attribute("language", "en");
  }
  attribute("platform", "");
  attribute("hardwareConcurrency", 1);
  attribute("userAgent", "Cloudflare-Workers");
  return navigator;
}

/**
 * A beacon sender over a Worker's `fetch` and `waitUntil`: the POST is sent and the event waits
 * for it, as workerd's `sendBeacon()` does during a request.
 */
export function beaconSender(
  fetch: (url: string, init: RequestInit) => Promise<unknown>,
  waitUntil?: (p: Promise<unknown>) => void,
): BeaconSender {
  return (url, body) => {
    const sent = Promise.resolve()
      .then(() => fetch(url, { method: "POST", body: body as BodyInit | null | undefined }))
      .then(
        () => {},
        () => {},
      );
    waitUntil?.(sent);
    return true;
  };
}

/**
 * Worker code's `navigator` and `Navigator` globals for `flags` (`navigatorFlagsOf`): workerd's,
 * or neither (undefined) without `global_navigator`.
 */
export function navigatorGlobals(
  flags: { global: boolean; language: boolean },
  send?: BeaconSender,
): { navigator: object | undefined; Navigator: typeof Navigator | undefined } {
  return flags.global
    ? { navigator: workersNavigator({ language: flags.language, send }), Navigator }
    : { navigator: undefined, Navigator: undefined };
}
