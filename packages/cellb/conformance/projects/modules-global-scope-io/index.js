// Operations tried while the module is evaluated (global scope), then in microtasks queued
// there, then in a request: what each does (statewalker/cellb.dev#569).
import { connect } from "cloudflare:sockets";
import { env } from "cloudflare:workers";

const outcome = (run) => {
  try {
    const value = run();
    if (value && typeof value.then === "function")
      return value.then(
        (v) => ({ resolved: describe(v) }),
        (e) => ({ rejected: `${e?.name}: ${e?.message}` }),
      );
    return { returned: describe(value) };
  } catch (e) {
    return { threw: `${e?.name}: ${e?.message}` };
  }
};

function describe(v) {
  if (v === undefined || v === null) return String(v);
  if (typeof v === "string") return /^[0-9a-f-]{36}$/.test(v) ? "uuid" : v;
  if (typeof v === "number") return "number";
  if (ArrayBuffer.isView(v)) return `${v.constructor.name}(${v.byteLength})`;
  if (v instanceof ArrayBuffer) return `ArrayBuffer(${v.byteLength})`;
  return Object.prototype.toString.call(v);
}

const OPERATIONS = {
  fetch: () => fetch("http://127.0.0.1:9/"),
  connect: () => connect("127.0.0.1:9").opened,
  getRandomValues: () => crypto.getRandomValues(new Uint8Array(4)),
  randomUUID: () => crypto.randomUUID(),
  mathRandom: () => Math.random(),
  digest: () => crypto.subtle.digest("SHA-256", new Uint8Array(1)),
  generateKey: () =>
    crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, true, ["sign"]),
  kvGet: () => env.KV.get("missing"),
  newRequest: () => new Request("http://x/"),
};

// Each operation tried synchronously (its outcomes collected before any await)…
const tryAll = (names) => Object.fromEntries(names.map((name) => [name, outcome(OPERATIONS[name])]));
const settled = async (outcomes) => {
  const out = {};
  for (const [name, v] of Object.entries(outcomes)) out[name] = await v;
  return out;
};

// …at global scope…
const atGlobalScope = tryAll(Object.keys(OPERATIONS));
// …in a microtask queued there, and in one twenty microtasks later (the queue is drained at global
// scope)…
const inMicrotask = Promise.resolve().then(() => tryAll(Object.keys(OPERATIONS)));
let chain = Promise.resolve();
for (let i = 0; i < 20; i++) chain = chain.then(() => undefined);
const inLaterMicrotask = chain.then(() => tryAll(Object.keys(OPERATIONS)));
// …and in a request (but fetch() and connect(), whose errors there are the network's).
const IN_REQUEST = new Set(Object.keys(OPERATIONS).filter((n) => n !== "fetch" && n !== "connect"));

// Each path answers for some of them: I/O, random values, bindings.
const GROUPS = {
  "/io": ["fetch", "connect", "mathRandom", "digest", "newRequest"],
  "/random": ["getRandomValues", "randomUUID", "generateKey"],
  "/bindings": ["kvGet"],
};
const only = (names, outcomes) =>
  Object.fromEntries(names.filter((n) => n in outcomes).map((n) => [n, outcomes[n]]));

export default {
  async fetch(request) {
    const names = GROUPS[new URL(request.url).pathname];
    if (!names) return new Response("no such group", { status: 404 });
    return Response.json({
      global: await settled(only(names, atGlobalScope)),
      microtask: await settled(only(names, await inMicrotask)),
      laterMicrotask: await settled(only(names, await inLaterMicrotask)),
      request: await settled(tryAll(names.filter((n) => IN_REQUEST.has(n)))),
    });
  },
};
