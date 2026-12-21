import { format } from "node:util";
import { describe, expect, it } from "vitest";
import { formatConsoleArgs } from "../conformance/console-format.js";

// workerd writes each console call as Node's util.format does (its console ports Node's inspect),
// and the conformance runs format what Worker code logs the same way to compare with its lines,
// in Node and in a browser: the port must give Node's own text.
class Point {
  constructor(
    public x: number,
    public y: number,
  ) {}
}
const nested = { a: 1, b: { c: 2, d: [1, 2, { e: 3 }] } };
const cases: unknown[][] = [
  ["plain text"],
  ["s", { a: 1 }, [1, 2]],
  ["q", "it's", { s: "it's", d: 'say "hi"', b: `both ' and "`, n: "a\nb", t: "tab\there" }],
  [{ deep: { a: { b: { c: { d: 1 } } } } }],
  [{ long: "x".repeat(40), other: "y".repeat(30), third: 3 }],
  [Array.from({ length: 27 }, (_, i) => i + 1)],
  [Array.from({ length: 120 }, (_, i) => i)],
  [Array.from({ length: 9 }, (_, i) => `item-${i}`)],
  [-0, 0, 1.5, 10n, true, null, undefined, Number.NaN, Number.POSITIVE_INFINITY],
  [{ "a-b": 1, "1x": 2, valid_id: 3, $d: 4, "": 5 }],
  [[], {}, [[]], [{}], [[1, [2, [3, [4]]]]]],
  [new Date(0)],
  [{ f() {}, g: () => 1, h: async () => 1, i: function* gen() {} }],
  [new Map([["a", 1]]), new Set([1, "two"]), new Map(), new Set()],
  ["%s and %d", "str", 42, "extra"],
  ["%i %f %j %% %c|", "42.9", "1.5", { j: 1 }, "color: red"],
  ["%s", { obj: true }, "%o", [1]],
  ["%i and %d", "0x10", "0x10"],
  ["100%", "done"],
  [{ workerId: "hello-v1", level: "log" }],
  [{ path: "/job-1", createdAt: "2026-12-21T10:11:12.345Z" }],
  [
    {
      arr: [
        "aaaaaaaaaa",
        "bbbbbbbbbb",
        "cccccccccc",
        "dddddddddd",
        "eeeeeeeeee",
        "ffffffffff",
        "gggg",
      ],
    },
  ],
  [nested],
  [Symbol("x"), "end"],
  [Object.create(null), Object.assign(Object.create(null), { a: 1 })],
  [new Point(1, 2), new Point(3, 4), [new Point(5, 6)]],
  [new Uint8Array([1, 2, 3]), new Float64Array(0)],
  [{ s: "x".repeat(90) }],
  [{ s: `${"line one\n".repeat(3)}${"y".repeat(80)}` }],
  ["a", "b", 3, "c"],
  [{ a: { b: { c: {} } } }, { a: [{ b: [1, 2, 3] }] }],
  [{ e: new TypeError("inner") }],
  [new Error("outer", { cause: new Error("why") })],
  [Object.assign(new Error("no frames"), { stack: "Error: no frames", code: 7 })],
];

// Where workerd's port (internal_inspect.ts, v1.20261217.1) is older than the Node running the tests.
const workerdOwn: [unknown[], string][] = [
  [[{ [Symbol("k")]: 1, n: 2 }], "{ n: 2, Symbol(k): 1 }"],
  [[new Uint8Array([1, 2]).buffer], "ArrayBuffer { [Uint8Contents]: <01 02>, [byteLength]: 2 }"],
];

describe("console arguments as workerd prints them", () => {
  for (const args of cases)
    it(format("%o", args).slice(0, 60), () => {
      expect(formatConsoleArgs(args)).toBe(format(...args));
    });
  for (const [args, text] of workerdOwn)
    it(text, () => {
      expect(formatConsoleArgs(args)).toBe(text);
    });
});
