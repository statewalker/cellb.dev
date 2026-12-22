// Promises a Durable Object's event makes and another request settles, beyond
// actor-cross-context-promise-test.js (statewalker/cellb.dev#339): with
// handle_cross_request_promise_resolution workerd runs the settlement's continuations in the
// object's context, behind its input lock, so they wait for its open blockConcurrencyWhile().
import { DurableObject } from "cloudflare:workers";

const shared = {};
const waitFor = async (what, read) => {
  for (let i = 0; i < 2000; i++) {
    const v = read();
    if (v !== undefined) return v;
    await scheduler.wait(1);
  }
  throw new Error(`timed out waiting for ${what}`);
};

// Holds the input lock until the other request said it settled, then 10 ms more.
async function holdUntilSettled(ctx, key, publish, order) {
  await ctx.blockConcurrencyWhile(async () => {
    publish();
    while (!shared[`${key}Done`]) await scheduler.wait(1);
    await scheduler.wait(10);
    order.push("critical section done");
  });
}

export class Holder extends DurableObject {
  // A resolve function of `new Promise(executor)`, published in the critical section.
  async executorResolve(key) {
    const order = [];
    let resolve;
    const promise = new Promise((r) => {
      resolve = r;
    });
    const settled = promise.then((v) => order.push(`settled ${v}`));
    await holdUntilSettled(this.ctx, key, () => (shared[key] = resolve), order);
    await settled;
    return order;
  }

  // Its reject function.
  async executorReject(key) {
    const order = [];
    let reject;
    const promise = new Promise((_, r) => {
      reject = r;
    });
    const settled = promise.catch((e) => order.push(`rejected ${e.message}`));
    await holdUntilSettled(this.ctx, key, () => (shared[key] = reject), order);
    await settled;
    return order;
  }

  // An async function of the object awaiting a promise that another request settles.
  async asyncFunction(key) {
    const order = [];
    const { promise, resolve } = Promise.withResolvers();
    const inner = (async () => {
      const v = await promise;
      order.push(`async function resumed ${v}`);
      return v;
    })();
    await holdUntilSettled(this.ctx, key, () => (shared[key] = resolve), order);
    order.push(`returned ${await inner}`);
    return order;
  }

  // A resolve function kept on the object (this), which another request reaches.
  async onTheObject(key) {
    const order = [];
    const { promise, resolve } = Promise.withResolvers();
    this.resolveLater = resolve;
    const settled = promise.then((v) => order.push(`settled ${v}`));
    shared[`${key}Object`] = this;
    await holdUntilSettled(this.ctx, key, () => (shared[key] = true), order);
    await settled;
    return order;
  }

  // Promise.withResolvers() of a subclass of Promise.
  async subclass(key) {
    class Sub extends Promise {}
    const order = [];
    const { promise, resolve } = Sub.withResolvers();
    order.push(`instanceof Sub ${promise instanceof Sub}`);
    const settled = promise.then((v) => order.push(`settled ${v}`));
    await holdUntilSettled(this.ctx, key, () => (shared[key] = resolve), order);
    await settled;
    return order;
  }

  // Promise.withResolvers(), settled by another object.
  async withResolvers(key) {
    const order = [];
    const { promise, resolve } = Promise.withResolvers();
    const settled = promise.then((v) => order.push(`settled ${v}`));
    await holdUntilSettled(this.ctx, key, () => (shared[key] = resolve), order);
    await settled;
    return order;
  }

  // Settled from the object's own code: at once, no waiting for its critical section.
  async ownSettlement() {
    const order = [];
    const { promise, resolve } = Promise.withResolvers();
    const settled = promise.then(() => order.push("settled"));
    await this.ctx.blockConcurrencyWhile(async () => {
      resolve();
      await scheduler.wait(10);
      order.push("critical section done");
    });
    await settled;
    return order;
  }

  // An async function's promise made by the object, awaited by another request.
  publishAsyncResult() {
    shared.asyncResult = (async () => {
      await scheduler.wait(5);
      return "from the object";
    })();
    return "published";
  }

  // What a promise is in an object's code.
  identity() {
    return identity();
  }
}

export class Settler extends DurableObject {
  // Another object settles the Holder's promise.
  async settle(key, value) {
    const resolve = await waitFor(key, () => shared[key]);
    shared[key] = undefined;
    resolve(value);
    shared[`${key}Done`] = true;
    return "settled";
  }
}

function identity() {
  const p = new Promise(() => {});
  const r = Promise.resolve(1);
  class Sub extends Promise {}
  const s = new Sub((res) => res(1));
  let callWithoutNew;
  try {
    Promise(() => {});
    callWithoutNew = "no error";
  } catch (e) {
    callWithoutNew = e.name;
  }
  let badExecutor;
  try {
    new Promise(1);
    badExecutor = "no error";
  } catch (e) {
    badExecutor = e.name;
  }
  return {
    instanceofPromise: p instanceof Promise,
    asyncInstanceof: (async () => {})() instanceof Promise,
    resolveIdentity: Promise.resolve(p) === p,
    resolveOfAsync: (() => {
      const a = (async () => {})();
      return Promise.resolve(a) === a;
    })(),
    prototype: Object.getPrototypeOf(p) === Promise.prototype,
    resolvedPrototype: Object.getPrototypeOf(r) === Promise.prototype,
    name: Promise.name,
    length: Promise.length,
    tag: Object.prototype.toString.call(p),
    subInstanceof: s instanceof Sub && s instanceof Promise,
    subResolve: Sub.resolve(1) instanceof Sub,
    subThen: s.then(() => {}) instanceof Sub,
    thenOfPromise: p.then(() => {}) instanceof Promise,
    species: Promise[Symbol.species] === Promise,
    callWithoutNew,
    badExecutor,
    statics: ["all", "allSettled", "any", "race", "reject", "resolve", "withResolvers"].every(
      (n) => typeof Promise[n] === "function",
    ),
  };
}

const run = async (name, test) => {
  try {
    return await test();
  } catch (e) {
    return `${e.name}: ${e.message}`;
  }
};

export default {
  async fetch(request, env) {
    const holder = (name) => env.A.get(env.A.idFromName(name));
    const settleFromWorker = async (key, value, how = (f) => f(value)) => {
      const f = await waitFor(key, () => shared[key]);
      shared[key] = undefined;
      how(f);
      shared[`${key}Done`] = true;
    };
    const out = {};
    // `new Promise(executor)` and a subclass of Promise: CellB keeps Worker code's `Promise` the
    // realm's, so their resolvers settle at once (pinned, docs/gaps.md).
    if (new URL(request.url).pathname === "/executor") {
      out.executorResolve = await run("executorResolve", async () => {
        const pending = holder("executorResolve").executorResolve("executorResolve");
        await settleFromWorker("executorResolve", "v");
        return await pending;
      });
      out.executorReject = await run("executorReject", async () => {
        const pending = holder("executorReject").executorReject("executorReject");
        await settleFromWorker("executorReject", new Error("no"));
        return await pending;
      });
      out.subclass = await run("subclass", async () => {
        const pending = holder("subclass").subclass("subclass");
        await settleFromWorker("subclass", "v");
        return await pending;
      });
      return Response.json(out);
    }
    out.asyncFunction = await run("asyncFunction", async () => {
      const pending = holder("asyncFunction").asyncFunction("asyncFunction");
      await settleFromWorker("asyncFunction", "v");
      return await pending;
    });
    out.onTheObject = await run("onTheObject", async () => {
      const pending = holder("onTheObject").onTheObject("onTheObject");
      await waitFor("onTheObject", () => shared.onTheObject);
      shared.onTheObject = undefined;
      shared.onTheObjectObject.resolveLater("v");
      shared.onTheObjectDone = true;
      return await pending;
    });
    out.fromAnotherObject = await run("fromAnotherObject", async () => {
      const pending = holder("fromAnotherObject").withResolvers("fromAnotherObject");
      const settler = env.B.get(env.B.idFromName("settler"));
      const by = await settler.settle("fromAnotherObject", "w");
      return [by, ...(await pending)];
    });
    out.ownSettlement = await run("ownSettlement", () => holder("own").ownSettlement());
    out.asyncResultAcrossRequests = await run("asyncResultAcrossRequests", async () => {
      const published = await holder("asyncResult").publishAsyncResult();
      return [published, await shared.asyncResult];
    });
    out.identityInObject = await run("identityInObject", () => holder("identity").identity());
    out.identityInWorker = identity();
    return Response.json(out);
  },
};
