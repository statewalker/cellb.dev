import { describe, expect, it } from "vitest";
import { nodeModuleLoader } from "../src/project/node-project.js";

// While a Worker's module is evaluated, and in the microtasks it queued then, workerd refuses its
// I/O (io/io-context.h, `IoContext::current()`): fetch() rejects and connect() throws
// `Disallowed operation called within global scope. …`; once it serves, they reach the network
// (statewalker/cellb.dev#569). P09's `modules-global-scope-io` and `wd-loader-global-scope` cover
// projects, worker threads and browsers; this, code a Worker Loader loads into its loader's realm.
const DISALLOWED =
  "Error: Disallowed operation called within global scope. Asynchronous I/O (ex: fetch() or connect()), setting a timeout, and generating random values are not allowed within global scope. To fix this error, perform this operation within a handler. https://developers.cloudflare.com/workers/runtime-apis/handlers/";

const MAIN = `import { connect } from "cloudflare:sockets";
const outcome = (run) => {
  try {
    const v = run();
    if (v && typeof v.then === "function")
      return v.then(() => "resolved", (e) => "rejected " + e.name + ": " + e.message);
    return "returned";
  } catch (e) {
    return "threw " + e.name + ": " + e.message;
  }
};
const tryBoth = () => ({
  fetch: outcome(() => fetch("http://127.0.0.1:9/")),
  connect: outcome(() => connect("127.0.0.1:9").opened),
});
const settled = async (o) => ({ fetch: await o.fetch, connect: await o.connect });
const atGlobalScope = tryBoth();
let chain = Promise.resolve();
for (let i = 0; i < 20; i++) chain = chain.then(() => undefined);
const later = chain.then(tryBoth);
export default {
  async fetch() {
    return Response.json({
      global: await settled(atGlobalScope),
      later: await settled(await later),
      request: await settled(tryBoth()),
    });
  },
};`;

describe("a Worker loaded into its loader's realm, at its global scope", () => {
  it("has fetch() and connect() refused, and given once it serves", async () => {
    const m = (await nodeModuleLoader("p569", {
      compatibilityDate: "2026-12-17",
      mainModule: "main.js",
      modules: { "main.js": MAIN },
    })) as { default: { fetch(): Promise<Response> } };
    expect(await (await m.default.fetch()).json()).toEqual({
      global: { fetch: `rejected ${DISALLOWED}`, connect: `threw ${DISALLOWED}` },
      later: { fetch: `rejected ${DISALLOWED}`, connect: `threw ${DISALLOWED}` },
      // The network refuses a loopback address, as workerd's internet service does.
      request: {
        fetch:
          "rejected Error: Network connection failed: connecting to 127.0.0.1:9 is not allowed",
        connect: "rejected Error: proxy request failed, cannot connect to the specified address",
      },
    });
  });
});
