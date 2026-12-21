// The module that owns Fetch's texts (statewalker/cellb.dev#530): host objects hold the UTF-8 of
// the text Worker code set, one character per byte, and workerd's classes present it as text.
// ASCII is its own UTF-8: it is never copied either way.
import { describe, expect, it } from "vitest";
import {
  checkStatusText,
  headerValue,
  hostGet,
  presentHeaders,
  utf8Bytes,
  utf8Text,
  WorkersHeaders,
} from "../src/ws/fetch-text.js";
import {
  hostRequest,
  hostResponse,
  PedanticWorkersResponse,
  presentResponse,
  WorkersRequest,
  WorkersResponse,
  workersFetch,
} from "../src/ws/workers-fetch.js";

const bytesOf = (text: string) => Buffer.from(text, "utf8").toString("latin1");

describe("UTF-8 as byte strings", () => {
  it("encodes text as its UTF-8, one character per byte", () => {
    expect(utf8Bytes("€ 東京")).toBe(bytesOf("€ 東京"));
    expect(utf8Bytes("é")).toBe("\xc3\xa9");
    expect(utf8Bytes("😀")).toBe(bytesOf("😀"));
    // v8's WriteUtf8 without replacement, as jsg converts a string: a lone surrogate's 3 bytes.
    expect(utf8Bytes("a\ud800b")).toBe("a\xed\xa0\x80b");
    const long = "€".repeat(30_000);
    expect(utf8Bytes(long)).toBe(bytesOf(long));
  });

  it("decodes bytes as workerd gives them to JavaScript", () => {
    expect(utf8Text(bytesOf("€ 東京"))).toBe("€ 東京");
    expect(utf8Text("\xe9")).toBe("\ufffd");
    expect(utf8Text("a\xed\xa0\x80b")).toBe("a\ufffd\ufffd\ufffdb");
    expect(utf8Text(bytesOf("\ufeffx"))).toBe("\ufeffx");
    // Not bytes (a character above U+00FF): its own text.
    expect(utf8Text("€")).toBe("€");
  });

  it("gives ASCII back as the very string", () => {
    const ascii = `x-${Math.random()}`;
    expect(utf8Bytes(ascii)).toBe(ascii);
    expect(utf8Text(ascii)).toBe(ascii);
  });

  it("normalizes a value and checks a status text with workerd's messages", () => {
    expect(headerValue(" \t€\r\n")).toBe(bytesOf("€"));
    expect(headerValue("a\x01\x7fb")).toBe("a\x01\x7fb");
    for (const v of ["a\0b", "a\rb", "a\nb"])
      expect(() => headerValue(v)).toThrow(new TypeError("Invalid header value."));
    expect(checkStatusText("€ é\t\x7f")).toBe("€ é\t\x7f");
    expect(() => checkStatusText("a\x01")).toThrow(new TypeError("Invalid statusText"));
    expect(() => checkStatusText("€", true)).toThrow(new TypeError("Invalid statusText"));
    expect(() => checkStatusText("a\x7f", true)).toThrow(new TypeError("Invalid statusText"));
    expect(checkStatusText("é", true)).toBe("é");
  });
});

describe("workerd's Headers over the host's", () => {
  it("keeps bytes and gives text", () => {
    const h = new WorkersHeaders({ a: "€", b: "x" });
    expect(h.get("a")).toBe("€");
    expect(hostGet(h, "a")).toBe(bytesOf("€"));
    expect([...h]).toEqual([
      ["a", "€"],
      ["b", "x"],
    ]);
    expect(() => h.append("é", "v")).toThrow(new TypeError("Invalid header name."));
    expect(() => h.getAll("a")).toThrow(
      new TypeError('getAll() can only be used with the header name "Set-Cookie".'),
    );
  });

  it("presents a host Headers without a copy", () => {
    const host = new Headers({ a: bytesOf("€") });
    expect(host instanceof WorkersHeaders).toBe(true);
    const presented = presentHeaders(host);
    expect(presented).toBe(host);
    expect(presented.get("a")).toBe("€");
    expect(new WorkersHeaders(host).get("a")).toBe("€");
  });

  it("refuses changes to immutable headers with workerd's message", () => {
    const h = presentHeaders(Response.error().headers);
    expect(() => h.set("a", "b")).toThrow(new TypeError("Can't modify immutable headers."));
  });
});

describe("workerd's Request and Response over the host's", () => {
  it("hands the host its own object when it holds ASCII alone", () => {
    const res = new WorkersResponse("x", { statusText: "Fine", headers: { a: "b" } });
    expect(hostResponse(res)).toBe(res);
    const req = new WorkersRequest("http://x/", { headers: { a: "b" } });
    expect(hostRequest(req)).toBe(req);
    const host = new Response("x", { headers: { a: bytesOf("€") } });
    expect(hostResponse(host)).toBe(host);
  });

  it("hands the host the bytes of text beyond ASCII, the body moved", async () => {
    const res = new WorkersResponse("body", {
      status: 299,
      statusText: "€\x7f",
      headers: { a: "€", b: "x" },
    });
    expect(res.statusText).toBe("€\x7f");
    const out = hostResponse(res);
    expect(out).not.toBe(res);
    expect(out.status).toBe(299);
    // The host's Response cannot hold DEL in a reason phrase.
    expect(Object.getOwnPropertyDescriptor(Response.prototype, "statusText")?.get?.call(out)).toBe(
      bytesOf("€"),
    );
    expect(hostGet(out.headers, "a")).toBe(bytesOf("€"));
    expect(await out.text()).toBe("body");
    expect(res.bodyUsed).toBe(true);
    const req = hostRequest(new WorkersRequest("http://x/", { headers: { a: "東京" } }));
    expect(hostGet(req.headers, "a")).toBe(bytesOf("東京"));
  });

  it("copies status texts and headers from a Response as workerd does", () => {
    const from = new WorkersResponse("x", {
      status: 202,
      statusText: "é\x7f",
      headers: { a: "€" },
    });
    const copy = new WorkersResponse("y", from);
    expect([copy.status, copy.statusText, copy.headers.get("a")]).toEqual([202, "é\x7f", "€"]);
    expect(from.clone().statusText).toBe("é\x7f");
  });

  it("reads a received reason phrase that is not ASCII as an empty status text", () => {
    const received = new Response("x", { status: 299, statusText: bytesOf("€") });
    expect(presentResponse(received, WorkersResponse, true).statusText).toBe("");
    const ascii = new Response("x", { status: 299, statusText: "Fine" });
    expect(presentResponse(ascii, WorkersResponse, true).statusText).toBe("Fine");
  });

  it("makes Response.json() as workerd does, pedantic_wpt aside", async () => {
    const r = WorkersResponse.json(undefined, { headers: { x: "€" } });
    expect(await r.text()).toBe("undefined");
    expect([...r.headers]).toEqual([
      ["content-type", "application/json"],
      ["x", "€"],
    ]);
    expect(() => PedanticWorkersResponse.json(undefined)).toThrow(
      new TypeError("Response.json() requires a value that can be serialized to JSON."),
    );
    expect(() => new PedanticWorkersResponse("x", { statusText: "€" })).toThrow(
      new TypeError("Invalid statusText"),
    );
  });

  it("wraps fetch() once: an init already in bytes goes as it is", async () => {
    const seen: (RequestInit | undefined)[] = [];
    const base = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(init);
      return new Response("x", { headers: { a: bytesOf("€") } });
    }) as typeof fetch;
    const twice = workersFetch(workersFetch(base));
    const res = await twice("http://x/", { headers: { b: "東京" } });
    expect(res.headers.get("a")).toBe("€");
    expect(res instanceof WorkersResponse).toBe(true);
    expect(hostGet(seen[0]?.headers as Headers, "b")).toBe(bytesOf("東京"));
  });
});
