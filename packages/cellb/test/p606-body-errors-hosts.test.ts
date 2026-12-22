import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// src/ws/body-errors.ts asks the host once, when it loads, whether its Body methods (`text()`,
// `json()`…) reject with the error a body's stream failed with, as workerd's do (and Node's), or
// hide it (Chromium's reject with `TypeError: Failed to fetch`). Worker code's Request and
// Response read the stream themselves only on a host that hides it. The browser suite runs in
// Chromium alone, so each of the probe's answers is pinned here, on a host faked over Node's
// Response (statewalker/cellb.dev#606).

const METHODS = ["arrayBuffer", "blob", "bytes", "formData", "json", "text"] as const;
type Method = (typeof METHODS)[number];

/** The calls of the fake host's Body methods: which method, on which object. */
let hostCalls: { name: Method; self: Response }[] = [];

/**
 * A host's Response, over Node's: its Body methods recorded and, on a host that hides a stream's
 * error, their rejection for a body they could read replaced by Chromium's (a JSON parse error
 * stays its own).
 */
function fakeHost(hides: boolean): typeof Response {
  const Host = class extends Response {};
  for (const name of METHODS) {
    const real = Response.prototype[name] as (this: Response) => Promise<unknown>;
    Object.defineProperty(Host.prototype, name, {
      async value(this: Response) {
        hostCalls.push({ name, self: this });
        const readable = this.body !== null && !this.bodyUsed && !this.body.locked;
        try {
          return await real.call(this);
        } catch (e) {
          if (hides && readable && !(e instanceof SyntaxError))
            throw new TypeError("Failed to fetch");
          throw e;
        }
      },
      writable: true,
      configurable: true,
    });
  }
  return Host;
}

/** body-errors.ts loaded on `Host`, its probe answered: Worker code's Response there. */
async function loadOn(Host: typeof Response): Promise<typeof Response> {
  vi.resetModules();
  vi.stubGlobal("Response", Host);
  try {
    const { bodyErrorsAsWorkerd } = await import("../src/ws/body-errors.js");
    const WorkerResponse = class extends Host {};
    bodyErrorsAsWorkerd(WorkerResponse.prototype);
    await new Promise((r) => setTimeout(r, 0)); // the probe's read has failed by now
    return WorkerResponse;
  } finally {
    vi.unstubAllGlobals();
  }
}

class StreamFailure extends Error {}

/** A body whose stream gives `chunks`, then fails. */
function failingBody(chunks: number[][]): { body: ReadableStream<Uint8Array>; error: Error } {
  const error = new StreamFailure("the body's stream failed");
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < chunks.length) c.enqueue(new Uint8Array(chunks[i++]));
      else c.error(error);
    },
  });
  return { body, error };
}

/** A body whose stream gives `chunks`, then ends. */
function chunked(...chunks: (number[] | string)[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      for (const chunk of chunks)
        c.enqueue(
          typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk),
        );
      c.close();
    },
  });
}

describe("on a host whose Body methods keep the stream's error (Node, workerd)", () => {
  let Host: typeof Response;
  let WorkerResponse: typeof Response;
  beforeAll(async () => {
    Host = fakeHost(false);
    WorkerResponse = await loadOn(Host);
  });
  beforeEach(() => {
    hostCalls = [];
  });

  it("the host keeps it (the fake as the probe saw it)", async () => {
    const { body, error } = failingBody([]);
    await expect(new Host(body).arrayBuffer()).rejects.toBe(error);
  });

  it("each method is the host's, on the body itself: it rejects with the stream's error", async () => {
    for (const name of METHODS) {
      const { body, error } = failingBody([[0x61]]);
      const res = new WorkerResponse(body);
      await expect(res[name]()).rejects.toBe(error);
      expect(hostCalls).toEqual([{ name, self: res }]);
      hostCalls = [];
    }
  });

  it("a body that reads is the host's method's, on the body itself", async () => {
    const res = new WorkerResponse(chunked('{"a"', ":1}"));
    expect(await res.json()).toEqual({ a: 1 });
    expect(hostCalls).toEqual([{ name: "json", self: res }]);
  });
});

describe("on a host whose Body methods hide the stream's error (Chromium's Failed to fetch)", () => {
  let Host: typeof Response;
  let WorkerResponse: typeof Response;
  beforeAll(async () => {
    Host = fakeHost(true);
    WorkerResponse = await loadOn(Host);
  });
  beforeEach(() => {
    hostCalls = [];
  });

  it("the host hides it (the fake as the probe saw it)", async () => {
    const { body } = failingBody([]);
    await expect(new Host(body).arrayBuffer()).rejects.toThrow(new TypeError("Failed to fetch"));
  });

  it("each method reads the stream itself: it rejects with the stream's error", async () => {
    for (const name of METHODS) {
      const { body, error } = failingBody([[0x61], [0x62]]);
      await expect(new WorkerResponse(body)[name]()).rejects.toBe(error);
      expect(hostCalls).toEqual([]); // the host never saw the stream that failed
    }
  });

  it("a body that reads goes to the host's method as the bytes it held, with its Content-Type", async () => {
    const res = new WorkerResponse(chunked([0x68, 0xc3], [0xa9, 0x6c, 0x6c, 0x6f]));
    expect(await res.text()).toBe("héllo"); // a character split between two chunks
    expect(hostCalls).toHaveLength(1);
    expect(hostCalls[0].name).toBe("text");
    expect(hostCalls[0].self).not.toBe(res);
    expect(await new WorkerResponse(chunked('{"a"', ":1}")).json()).toEqual({ a: 1 });
    await expect(new WorkerResponse(chunked("{x")).json()).rejects.toThrow(SyntaxError);
    expect(new Uint8Array(await new WorkerResponse(chunked([1, 2], [3])).arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(await new WorkerResponse(chunked([1, 2], [3])).bytes()).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    const blob = await new WorkerResponse(chunked("a", "b"), {
      headers: { "content-type": "text/x-test" },
    }).blob();
    expect([blob.type, await blob.text()]).toEqual(["text/x-test", "ab"]);
    const form = await new WorkerResponse(chunked("a=1&", "b=2"), {
      headers: { "content-type": "application/x-www-form-urlencoded" },
    }).formData();
    expect([...form]).toEqual([
      ["a", "1"],
      ["b", "2"],
    ]);
  });

  it("a null, used or locked body is the host's method's, on the body itself", async () => {
    const empty = new WorkerResponse(null);
    expect(await empty.text()).toBe("");
    expect(hostCalls).toEqual([{ name: "text", self: empty }]);

    const used = new WorkerResponse("a");
    expect(await used.text()).toBe("a");
    hostCalls = [];
    await expect(used.text()).rejects.toThrow(TypeError);
    expect(hostCalls).toEqual([{ name: "text", self: used }]);

    hostCalls = [];
    const locked = new WorkerResponse(chunked([1]));
    locked.body?.getReader();
    await expect(locked.arrayBuffer()).rejects.toThrow(TypeError);
    expect(hostCalls).toEqual([{ name: "arrayBuffer", self: locked }]);
  });
});
