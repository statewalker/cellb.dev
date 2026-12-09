import v8 from "node:v8";
import { describe, expect, it } from "vitest";
import { deserialize, serialize } from "../src/v8/serialize.js";

// Byte-for-byte against Node's own V8 serializer (the same engine celld's isolates use), for
// every value kind whose encoding Node does not override (Node writes typed arrays as its
// own host objects; V8 embedders without that delegate — celld — use 'B' + 'V').
const corpus: [string, unknown][] = [
  ["undefined", undefined],
  ["null", null],
  ["booleans", [true, false]],
  ["small ints", [0, 1, -1, 5, 1073741823, -1073741824]],
  ["doubles", [1.5, -0, 2 ** 40, Number.NaN, Number.POSITIVE_INFINITY, 1e-300]],
  ["bigints", [0n, 1n, -1n, 2n ** 64n, -(2n ** 127n) + 5n]],
  ["latin1", "héllo wörld"],
  ["two-byte", "ünïcødé ✓ 日本 😀"],
  ["empty string", ""],
  ["object", { a: 1, b: { c: [1, 2, "x"] }, "1": "numeric key", "": "empty key" }],
  ["dense array with props", Object.assign([1, 2, 3], { extra: true })],
  [
    "sparse array",
    (() => {
      const a: unknown[] = [];
      a[5] = "five";
      a[100] = 1;
      return a;
    })(),
  ],
  ["date", new Date(1234567890123)],
  ["regexp", /ab+c/gimsuy],
  [
    "map",
    new Map<unknown, unknown>([
      ["k", 1],
      [2, { x: 1 }],
    ]),
  ],
  ["set", new Set([1, "two", 3n])],
  ["boxed", [new Boolean(true), new Number(2.5), new String("s")]],
  [
    "shared references",
    (() => {
      const shared = { s: 1 };
      return { a: shared, b: shared, c: [shared] };
    })(),
  ],
  ["ArrayBuffer", new Uint8Array([1, 2, 3, 250]).buffer],
  [
    "errors",
    (() => {
      const errors = [
        new Error("boom"),
        new TypeError("t"),
        new RangeError("r"),
        new SyntaxError("s"),
      ];
      for (const e of errors) e.stack = `${e.name}: ${e.message}\n    at x`;
      return errors;
    })(),
  ],
];

describe("P12 V8 value serialization in TypeScript", () => {
  for (const [name, value] of corpus) {
    it(`${name}: same bytes as Node's V8, and back`, () => {
      const ours = serialize(value);
      expect(Buffer.from(ours).toString("hex")).toBe(v8.serialize(value).toString("hex"));
      expect(deserialize(new Uint8Array(v8.serialize(value)))).toEqual(value);
    });
  }

  it("typed arrays and DataView round-trip with V8's native encoding", () => {
    const values = [
      new Uint8Array([1, 2, 3]),
      new Int16Array([-1, 300]),
      new Float64Array([1.5, -2]),
      new BigInt64Array([1n, -5n]),
      new DataView(new Uint8Array([9, 8, 7]).buffer),
      { nested: new Uint8Array([4, 5]) },
    ];
    for (const v of values) {
      const back = deserialize(serialize(v));
      expect(back).toEqual(v);
    }
  });

  // statewalker/cellb.dev#419: a subclass of a typed array (Node's Buffer under nodejs_compat)
  // is cloned by its intrinsic kind, as V8 does: it comes back a plain Uint8Array.
  it("clones a typed array subclass (Buffer) as its base kind, as V8 does", () => {
    class Bytes extends Uint8Array {}
    const buf = Buffer.from("héllo");
    for (const v of [buf, new Bytes([1, 2, 3]), { files: { "a.txt": buf } }]) {
      const back = deserialize(serialize(v)) as Record<string, unknown>;
      const view = (
        ArrayBuffer.isView(back) ? back : (back.files as Record<string, unknown>)["a.txt"]
      ) as Uint8Array;
      expect(view.constructor).toBe(Uint8Array);
      const want = ArrayBuffer.isView(v) ? v : buf;
      expect([...view]).toEqual([...(want as Uint8Array)]);
    }
    // The same bytes as V8's own: Node's structuredClone gives a Uint8Array too.
    expect(structuredClone(buf).constructor).toBe(Uint8Array);
  });

  it("refuses functions and symbols like structured clone", () => {
    expect(() => serialize(() => 1)).toThrow(/could not be cloned/);
    expect(() => serialize({ f: Symbol("x") })).toThrow(/could not be cloned/);
  });

  // workerd writes errors as host objects under enhanced error serialization, and DOMExceptions
  // always (jsg/ser.c++): `\\`, a tag, then values inline. Bytes as workerd lays them out.
  it("reads workerd's error host objects", () => {
    const enc = new TextEncoder();
    const oneByte = (t: string) => [0x22, t.length, ...enc.encode(t)];
    // A RangeError (kind 3) with an own property `code: 7`, inside an array beside it.
    const range = deserialize(
      new Uint8Array([
        0xff,
        0x0f,
        0x41,
        0x02, // version 15, dense array of 2
        0x5c,
        0x0a,
        0x03,
        ...oneByte("bad 11"),
        0x6f,
        ...oneByte("code"),
        0x49,
        0x0e,
        0x7b,
        0x01,
        0x5e,
        0x01, // the second: a back-reference to the error (object 1)
        0x24,
        0x00,
        0x02,
      ]),
    ) as [RangeError & { code: number }, unknown];
    expect(range[0]).toBeInstanceOf(RangeError);
    expect(range[0].message).toBe("bad 11");
    expect(range[0].code).toBe(7);
    expect(range[1]).toBe(range[0]);
    // A custom name (kind 0, the name first), no other properties.
    const custom = deserialize(
      new Uint8Array([
        0xff,
        0x0f,
        0x5c,
        0x0a,
        0x00,
        ...oneByte("MyError"),
        ...oneByte("m"),
        0x6f,
        0x7b,
        0x00,
      ]),
    ) as Error;
    expect([custom.name, custom.message]).toEqual(["MyError", "m"]);
    // A DOMException (tag 24): name and message length-delimited, no stack, no properties.
    const dom = deserialize(
      new Uint8Array([
        0xff,
        0x0f,
        0x5c,
        0x18,
        0x0d,
        ...enc.encode("AbortError..."),
        0x02,
        ...enc.encode("hi"),
        0x00,
        0x00,
      ]),
    ) as DOMException;
    expect(dom).toBeInstanceOf(DOMException);
    expect([dom.name, dom.message]).toEqual(["AbortError...", "hi"]);
  });
});
