// The outbound hook: Worker code's `fetch()` runs on the host process's `fetch` on both runners
// (CellB on Node shares the process; wrangler's createTestHarness routes Worker subrequests back
// through Node), so replacing `globalThis.fetch` decides where every subrequest goes.
//
// Handlers answer the hosts they stand in for. Loopback passes through. Anything else is refused
// when `offline` is set, so a run cannot reach the internet by accident, and is reported.
export type OutboundHandler = (request: Request) => Promise<Response | null> | Response | null;

export interface Outbound {
  /** Hosts that were asked for and refused (offline) or passed to the network. */
  unhandled: Map<string, number>;
  restore(): void;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function installOutbound(
  handlers: OutboundHandler[],
  options: { offline?: boolean } = {},
): Outbound {
  const original = globalThis.fetch;
  const unhandled = new Map<string, number>();
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (LOOPBACK.has(url.hostname)) return original(input, init);
    for (const handler of handlers) {
      const answer = await handler(request.clone());
      if (answer) return answer;
    }
    unhandled.set(url.hostname, (unhandled.get(url.hostname) ?? 0) + 1);
    if (options.offline) {
      return new Response(`offline: no local stand-in for ${url.hostname}`, { status: 503 });
    }
    return original(input, init);
  };
  return {
    unhandled,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}
