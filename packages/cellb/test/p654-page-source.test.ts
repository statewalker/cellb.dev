import { describe, expect, it } from "vitest";
import { pageSourceHeaders } from "../src/project/page-source.js";
import { H } from "../src/transport/cells-link.js";

// The origin, site and referrer of a page's request, as a ServiceWorker can tell them
// (statewalker/cellb.dev#654). What each request looks like there, and what Chromium sends on the
// wire for it, was recorded from Chrome 159.
const APP = "http://app.test";
const EVIL = "http://evil.test";

const source = (method: string, mode: RequestMode, referrer: string, origin?: string) => {
  const headers = new Headers(origin === undefined ? {} : { origin });
  const h = new Headers(pageSourceHeaders({ method, mode, referrer, headers }, APP));
  return [h.get(H.origin), h.get(H.fetchSite), h.get(H.referer)];
};

describe("P654 where a page's request comes from", () => {
  it("a page's own fetch: same-origin, with Origin on a write", () => {
    const page = `${APP}/page`;
    expect(source("POST", "cors", page)).toEqual([APP, "same-origin", page]);
    expect(source("DELETE", "same-origin", page)).toEqual([APP, "same-origin", page]);
    expect(source("POST", "no-cors", "")).toEqual([APP, "same-origin", null]);
    expect(source("GET", "cors", page)).toEqual([null, "same-origin", page]);
    expect(source("HEAD", "cors", "about:client")).toEqual([null, "same-origin", null]);
  });

  it("a form's POST: the Origin the browser gave it", () => {
    expect(source("POST", "navigate", `${APP}/page`, APP)).toEqual([
      APP,
      "same-origin",
      `${APP}/page`,
    ]);
    expect(source("POST", "navigate", `${EVIL}/`, EVIL)).toEqual([EVIL, null, `${EVIL}/`]);
    expect(source("POST", "navigate", "", "null")).toEqual(["null", null, null]);
  });

  it("another site's redirect of this origin's own form is not same-origin", () => {
    expect(source("POST", "navigate", `${APP}/page`, "null")).toEqual([
      "null",
      null,
      `${APP}/page`,
    ]);
  });

  it("a navigation without an Origin claims none", () => {
    expect(source("GET", "navigate", `${APP}/page`)).toEqual([null, null, `${APP}/page`]);
    expect(source("POST", "navigate", `${APP}/page`)).toEqual([null, null, `${APP}/page`]);
  });
});
