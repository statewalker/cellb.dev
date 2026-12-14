import { afterEach, describe, expect, it } from "vitest";
import { injectHeadTag } from "../src/project/html-inject.js";
import { pageScriptOptions, pageScriptTag } from "../src/ws/page-script.js";
import { installPageWebSocket } from "../src/ws/page-websocket.js";

// A page served by a root project opens WebSockets to it unchanged (statewalker-root#778): a
// ServiceWorker cannot intercept the network's sockets, so the router inserts a script into the
// project's pages (`root.pageScript`) that routes the page's sockets through it.

const TAG = (nonce?: string) => `<script src="/p.js"${nonce ? ` nonce="${nonce}"` : ""}></script>`;

/** `html` served in `chunks` (split at those offsets), through the insertion. */
async function inserted(
  html: string,
  init: ResponseInit = { headers: { "content-type": "text/html; charset=utf-8" } },
  cuts: number[] = [],
): Promise<Response> {
  const bytes = new TextEncoder().encode(html);
  const edges = [0, ...cuts, bytes.length];
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < edges.length - 1; i++) c.enqueue(bytes.slice(edges[i], edges[i + 1]));
      c.close();
    },
  });
  return injectHeadTag(new Response(body, init), TAG);
}

describe("P98 the page script in a root project's pages", () => {
  it("goes first in <head>, attributes and quoted '>' included, the status kept", async () => {
    const res = await inserted(
      `<!doctype html><html><head data-x="a>b" lang=en><title>t</title></head><body></body></html>`,
      { status: 404, statusText: "Nope", headers: { "content-type": "text/html" } },
    );
    expect(res.status).toBe(404);
    expect(res.statusText).toBe("Nope");
    expect(await res.text()).toBe(
      `<!doctype html><html><head data-x="a>b" lang=en>${TAG()}<title>t</title></head><body></body></html>`,
    );
  });

  it("finds <head> split across chunks, and drops the stale content-length", async () => {
    const html = "<!DOCTYPE html>\n<HTML>\n<HEAD>\n<script type=module src=m.js></script>";
    const res = await inserted(
      html,
      { headers: { "content-type": "text/html", "content-length": String(html.length) } },
      [17, 20, 22],
    );
    expect(res.headers.get("content-length")).toBeNull();
    expect(await res.text()).toBe(
      `<!DOCTYPE html>\n<HTML>\n<HEAD>${TAG()}\n<script type=module src=m.js></script>`,
    );
  });

  it("waits past a comment split across chunks that mentions <head>", async () => {
    const html = `<!doctype html><!-- the <head> is below --><html><head></head>`;
    const res = await inserted(html, undefined, [html.indexOf(" is below")]);
    expect(await res.text()).toBe(
      `<!doctype html><!-- the <head> is below --><html><head>${TAG()}</head>`,
    );
  });

  it("skips <header> and a <head> in a comment", async () => {
    const res = await inserted(`<!-- <head> --><html><header></header><head></head>`);
    expect(await res.text()).toBe(`<!-- <head> --><html><header></header><head>${TAG()}</head>`);
  });

  it("without <head>: after <html>, else after the doctype (never before it), else first", async () => {
    expect(await (await inserted(`<!doctype html><html lang=en><body>x`)).text()).toBe(
      `<!doctype html><html lang=en>${TAG()}<body>x`,
    );
    expect(await (await inserted(`<!doctype html><p>x`)).text()).toBe(
      `<!doctype html>${TAG()}<p>x`,
    );
    expect(await (await inserted(`<p>x`)).text()).toBe(`${TAG()}<p>x`);
  });

  it("carries the nonce of the response's script-src", async () => {
    const res = await inserted(`<head></head>`, {
      headers: {
        "content-type": "text/html",
        "content-security-policy": "default-src 'self'; script-src 'self' 'nonce-abc123'",
      },
    });
    expect(await res.text()).toBe(`<head>${TAG("abc123")}</head>`);
  });

  it("leaves alone what it cannot change safely: not HTML, encoded, UTF-16, bodiless", async () => {
    const json = new Response(`{"a":"<head>"}`, {
      headers: { "content-type": "application/json" },
    });
    expect(injectHeadTag(json, TAG)).toBe(json);
    const gzip = new Response("x", {
      headers: { "content-type": "text/html", "content-encoding": "gzip" },
    });
    expect(injectHeadTag(gzip, TAG)).toBe(gzip);
    const utf16 = new Response("x", { headers: { "content-type": "text/html; charset=UTF-16" } });
    expect(injectHeadTag(utf16, TAG)).toBe(utf16);
    const none = new Response(null, { status: 204, headers: { "content-type": "text/html" } });
    expect(injectHeadTag(none, TAG)).toBe(none);
  });
});

describe("P98 the page script's tag, the router's and the script's one contract", () => {
  it("carries the passthrough paths and the nonce, read back by the script", () => {
    const tag = pageScriptTag("/p.js", ["/__cellb/", '/"odd"&<'], "n1");
    expect(tag).toMatch(/^<script src="\/p\.js" data-passthrough="[^"]*" nonce="n1"><\/script>$/);
    const value = /data-passthrough="([^"]*)"/.exec(tag)?.[1] ?? "";
    // What the browser's attribute parsing gives the script.
    const attribute = value
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, "<")
      .replace(/&amp;/g, "&");
    expect(pageScriptOptions(attribute)).toEqual({ passthrough: ["/__cellb/", '/"odd"&<'] });
    expect(pageScriptOptions(null)).toEqual({ passthrough: [] });
    expect(pageScriptOptions("not json")).toEqual({ passthrough: [] });
  });
});

// The page's WebSocket, on a stand-in page: `location`, a controlling ServiceWorker and a native
// class that records what it opened.
describe("P98 the page's WebSocket", () => {
  const g = globalThis as Record<string | symbol, unknown>;
  const saved = { WebSocket: g.WebSocket, location: g.location, navigator: g.navigator };
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete g[k];
      else Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
    }
    delete g[Symbol.for("cellb.pageWebSocket")];
  });

  function page(controlled: boolean) {
    const opened: string[] = [];
    class Native {
      static readonly OPEN = 1;
      constructor(readonly url: string) {
        opened.push(String(url));
      }
    }
    const posted: unknown[] = [];
    const controller = { postMessage: (m: unknown) => posted.push(m) };
    const set = (k: string, v: unknown) =>
      Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
    set("WebSocket", Native);
    set("location", new URL("http://app.test/page"));
    set("navigator", {
      serviceWorker: controlled
        ? { controller, ready: Promise.resolve({ active: controller }) }
        : { controller: null },
    });
    return { Native, opened, posted };
  }

  it("routes this origin's sockets through the ServiceWorker, others and passthrough natively", async () => {
    const { Native, opened, posted } = page(true);
    installPageWebSocket({ passthrough: ["/__cellb/"] });
    const WS = g.WebSocket as unknown as new (url: string) => { url: string };
    expect(WS).not.toBe(Native);
    expect((WS as unknown as { OPEN: number }).OPEN).toBe(1);
    expect(WS.name).toBe("WebSocket");

    new WS("ws://elsewhere.test/x");
    new WS("/__cellb/socket");
    expect(opened).toEqual(["ws://elsewhere.test/x", "/__cellb/socket"]);

    const routed = new WS("connect");
    expect(routed.url).toBe("ws://app.test/connect");
    expect(routed).toBeInstanceOf(WS);
    await new Promise((r) => setTimeout(r, 0));
    expect(posted).toEqual([
      expect.objectContaining({ type: "cells-ws", url: "ws://app.test/connect" }),
    ]);
    expect(opened).toHaveLength(2);
  });

  it("changes nothing on a page no ServiceWorker controls, and installs once", () => {
    const { Native } = page(false);
    expect(installPageWebSocket()).toBe(Native);
    expect(g.WebSocket).toBe(Native);
    page(true);
    installPageWebSocket();
    const first = g.WebSocket;
    installPageWebSocket();
    expect(g.WebSocket).toBe(first);
  });
});
