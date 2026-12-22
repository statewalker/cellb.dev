import { describe, expect, it } from "vitest";
import {
  isWorkerdMessage,
  messagesOfWrites,
  workerConsole,
  workerConsoleOfStructured,
} from "../conformance/workerd-logs.js";

// How the recorders tell the Worker's console from workerd's own messages (statewalker/cellb.dev#537),
// on what workerd 1.20261217.1 wrote: `workerd serve`'s stderr read one write at a time (a FIFO in
// packet mode), and Miniflare's structured logs, for a Worker that logs at every level, throws, and
// has a Durable Object log a warning and an error.
const bytes = (s: string) => new TextEncoder().encode(s);
const SERVE_STDERR = [
  "Listening on http://127.0.0.1:19542",
  "\n",
  "warn line 1 true\n",
  "error line 2 of two\n",
  "multi\nline warn\n",
  "{\n  a: 1,\n  nested: { b: [ 1, 2, 3 ], c: 'xxxxxxxxxx' },\n  d: 'a long string to wrap the object over lines maybe'\n}\n",
  "TypeError: an error object\n    at Object.fetch (file:///bundle/index.js:31:20)\n",
  "tab\tand trailing space \n",
  "workerd/server/server/listen/mod.rs:483: error: Uncaught exception: workerd/jsg/value.h:1491: failed: remote.jsg.Error: thrown once\n",
  "warn from the object { n: 1 }\n",
  "error from the object\n",
].map(bytes);

describe("workerd serve's stderr, one write at a time", () => {
  it("keeps the Worker's console.warn and console.error, each message whole", () => {
    const messages = messagesOfWrites(SERVE_STDERR, 4096);
    expect(messages[0]).toBe("Listening on http://127.0.0.1:19542\n");
    expect(workerConsole(messages.slice(1))).toEqual([
      "warn line 1 true\n",
      "error line 2 of two\n",
      "multi\nline warn\n",
      "{\n  a: 1,\n  nested: { b: [ 1, 2, 3 ], c: 'xxxxxxxxxx' },\n  d: 'a long string to wrap the object over lines maybe'\n}\n",
      "TypeError: an error object\n    at Object.fetch (file:///bundle/index.js:31:20)\n",
      "tab\tand trailing space \n",
      "warn from the object { n: 1 }\n",
      "error from the object\n",
    ]);
  });

  it("leaves out workerd's own messages, the lines of one over several too", () => {
    // An error's message of two lines, thrown in a Durable Object and uncaught in the Worker.
    const messages = messagesOfWrites(
      [
        "workerd/server/server/listen/mod.rs:483: error: Uncaught exception: workerd/jsg/value.h:1491: failed: remote.jsg.Error: first line\nsecond line of DO error\n",
        "a warning after it\n",
        "_kj/async.c++:212: warning: a nested context's message\n",
        "service assets-routing-assets: Found 2 invalid redirect rule(s):\n  - a rule\n",
      ].map(bytes),
      4096,
    );
    expect(messages.map(isWorkerdMessage)).toEqual([true, false, true, true]);
    expect(workerConsole(messages)).toEqual(["a warning after it\n"]);
  });

  it("joins a message the command line writes in two, and a write split into pages", () => {
    // The pages here hold 16 bytes: a full page goes on in the next read even when it ends
    // with a newline, and a character split between two pages comes whole.
    const page = 16;
    const e = bytes("é");
    expect(
      messagesOfWrites(
        [
          bytes("Listening on x"),
          bytes("\n"),
          bytes("123456789012345\n"),
          bytes("6\n"),
          bytes("abcdefghijklmnop"),
          bytes("q\n"),
          new Uint8Array([...bytes("caf"), e[0]]),
          new Uint8Array([e[1], ...bytes("\n")]),
        ],
        page,
      ),
    ).toEqual(["Listening on x\n", "123456789012345\n6\n", "abcdefghijklmnopq\n", "café\n"]);
  });

  it("gives what a process left unended as a last message", () => {
    expect(messagesOfWrites([bytes("done\n"), bytes("cut")], 4096)).toEqual(["done\n", "cut"]);
  });
});

describe("Miniflare's structured logs", () => {
  const entry = (level: string, message: string, source?: string) =>
    JSON.stringify({ timestamp: 1797934444049, level, ...(source ? { source } : {}), message });

  it("keeps every console entry and stderr's text, not KJ's entries nor the command line's", () => {
    const stdout = [
      entry("log", "log line"),
      entry("warn", "warn line 1 true"),
      entry("error", "{\n  a: 1,\n  nested: { b: [ 1, 2, 3 ], c: 'xxxxxxxxxx' }\n}"),
      entry("info", "info line"),
      entry("debug", "debug line"),
      entry(
        "error",
        "Uncaught exception: workerd/jsg/value.h:1491: failed: remote.jsg.Error: thrown once",
        "workerd/server/server/listen/mod.rs:483",
      ),
      "",
    ].join("\n");
    const stderr = [
      entry(
        "warn",
        "service x: a warning of the command line",
        "workerd/server/server/entry.rs:270",
      ),
      "A warning workerd gives about the Worker's code",
      "",
    ].join("\n");
    expect(workerConsoleOfStructured(stdout, stderr)).toEqual([
      "log line",
      "warn line 1 true",
      "{\n  a: 1,\n  nested: { b: [ 1, 2, 3 ], c: 'xxxxxxxxxx' }\n}",
      "info line",
      "debug line",
      "A warning workerd gives about the Worker's code",
    ]);
  });

  it("keeps a stdout line that is no entry as it is", () => {
    expect(workerConsoleOfStructured("{not json}\nplain\n", "")).toEqual(["{not json}", "plain"]);
  });
});
