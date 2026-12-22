// A browser realm's Worker Loader gives each module of the code it loads workerd's globals of the
// code's own flags (statewalker/cellb.dev#590), declared at the module's top, unless the module may
// declare the name itself: two declarations of one name in a module are a SyntaxError, where on
// workerd the module's own shadows the global. Any doubt counts as a declaration.
import { describe, expect, test } from "vitest";
import { mayDeclare } from "../src/project/browser-modules.js";

describe("P590 a loaded module that may declare a Workers global keeps its own", () => {
  test.each([
    ["export class Response {}", "Response"],
    ["const Headers = 1;", "Headers"],
    ["let Request = 2;", "Request"],
    ["function fetch() {}", "fetch"],
    ["async function* fetch() {}", "fetch"],
    ["var a = 1, Response = 2;", "Response"],
    ["var a, Response;", "Response"],
    ["const { Response } = globalThis;", "Response"],
    ["const [Request] = list;", "Request"],
    ["import { Response } from 'x';", "Response"],
    ['import Response from "x";', "Response"],
    ['import * as Response from "x";', "Response"],
    ['import {\n  a,\n  Response,\n} from "x";', "Response"],
    ["const console = { log() {} };", "console"],
    // Doubts: a nested declaration, words in a string.
    ["export default { fetch() { const Response = 1; return Response; } };", "Response"],
    ['const s = "let Request = 1";', "Request"],
  ])("%j declares %s", (text, name) => {
    expect(mayDeclare(text, name)).toBe(true);
  });

  test.each([
    ["export default { async fetch(req) { return new Response('x'); } };", "fetch"],
    ["export default { async fetch(req) { return new Response('x'); } };", "Response"],
    ["const r = await fetch(url); return new Response(r.body, r);", "fetch"],
    ["const r = await fetch(url); return new Response(r.body, r);", "Response"],
    ["new Request(input, init); globalThis.Response;", "Response"],
    ["import { x } from './a.js';\nconst res = new Response('x');", "Response"],
    ["console.log(new Headers());", "console"],
    ["const ResponseX = 1;", "Response"],
    ["const url = import.meta.url; new Response('x');", "Response"],
    ["export class Box { fetch() { return fetch('x'); } }", "fetch"],
  ])("%j does not declare %s", (text, name) => {
    expect(mayDeclare(text, name)).toBe(false);
  });
});
