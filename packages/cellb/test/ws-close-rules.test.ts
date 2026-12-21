// workerd's close() checks by compatibility flags (statewalker/cellb.dev#274): codes by
// `pedantic_wpt`, the 123-byte reason limit by `websocket_close_reason_byte_limit`.
import { describe, expect, it } from "vitest";
import { webSocketFlagsOf } from "../src/project/wrangler.js";
import { checkClose } from "../src/ws/frames.js";
import { webSocketPairClass } from "../src/ws/server.js";

const refusal = (f: () => void): string | undefined => {
  try {
    f();
    return undefined;
  } catch (e) {
    return `${(e as Error).name}: ${(e as Error).message}`;
  }
};

describe("checkClose", () => {
  const legacy = { pedanticWpt: false, reasonByteLimit: true };
  const pedantic = { pedanticWpt: true, reasonByteLimit: false };
  it("takes 1000-4999 but 1004-1006 and 1015 without pedantic_wpt", () => {
    for (const ok of [1000, 1001, 1003, 1007, 1014, 1016, 2999, 3000, 4999])
      expect(refusal(() => checkClose(ok, undefined, legacy))).toBeUndefined();
    for (const bad of [999, 1004, 1005, 1006, 1015, 5000])
      expect(refusal(() => checkClose(bad, undefined, legacy))).toBe(
        `InvalidAccessError: Invalid WebSocket close code: ${bad}.`,
      );
  });
  it("takes only 1000 and 3000-4999 with pedantic_wpt", () => {
    for (const ok of [1000, 3000, 4999])
      expect(refusal(() => checkClose(ok, undefined, pedantic))).toBeUndefined();
    for (const bad of [1001, 1014, 2999, 5000])
      expect(refusal(() => checkClose(bad, undefined, pedantic))).toBeDefined();
  });
  it("limits the reason to 123 UTF-8 bytes only with the limit on", () => {
    expect(refusal(() => checkClose(1000, "a".repeat(123), legacy))).toBeUndefined();
    expect(refusal(() => checkClose(1000, "é".repeat(62), legacy))).toBe(
      "SyntaxError: WebSocket close reason must not be longer than 123 bytes when UTF-8 encoded.",
    );
    expect(refusal(() => checkClose(1000, "a".repeat(300), pedantic))).toBeUndefined();
  });
  it("refuses a reason without a code", () => {
    expect(refusal(() => checkClose(undefined, "why", legacy))).toBe(
      "InvalidAccessError: If you specify a WebSocket close reason, you must also specify a code.",
    );
    expect(refusal(() => checkClose(undefined, undefined, legacy))).toBeUndefined();
  });
});

describe("webSocketFlagsOf", () => {
  it("turns the reason limit on from 2026-03-03, and the flags override the date", () => {
    expect(webSocketFlagsOf({ compatibility_date: "2026-03-02" }).reasonByteLimit).toBe(false);
    expect(webSocketFlagsOf({ compatibility_date: "2026-03-03" }).reasonByteLimit).toBe(true);
    expect(
      webSocketFlagsOf({
        compatibility_date: "2026-01-01",
        compatibility_flags: ["websocket_close_reason_byte_limit"],
      }).reasonByteLimit,
    ).toBe(true);
    expect(
      webSocketFlagsOf({
        compatibility_date: "2026-12-01",
        compatibility_flags: ["no_websocket_close_reason_byte_limit"],
      }).reasonByteLimit,
    ).toBe(false);
  });
  it("reads pedantic_wpt, which non_pedantic_wpt turns off", () => {
    expect(webSocketFlagsOf({ compatibility_flags: ["pedantic_wpt"] }).pedanticWpt).toBe(true);
    // Naming both is workerd's error, reported as such (p274-compat-flags.test.ts).
    expect(webSocketFlagsOf({ compatibility_flags: ["non_pedantic_wpt"] }).pedanticWpt).toBe(false);
  });
});

describe("webSocketPairClass", () => {
  it("gives both ends the project's rules, one class per combination", () => {
    const flags = { standardBinaryType: true, pedanticWpt: true, reasonByteLimit: false };
    const Pair = webSocketPairClass(flags);
    expect(webSocketPairClass({ ...flags })).toBe(Pair);
    const pair = new Pair();
    expect(pair[0].binaryType).toBe("blob");
    pair[1].accept();
    expect(refusal(() => pair[1].close(1001))).toBe(
      "InvalidAccessError: Invalid WebSocket close code: 1001.",
    );
    expect(pair[0].closeRules).toEqual({ pedanticWpt: true, reasonByteLimit: false });
  });
});
