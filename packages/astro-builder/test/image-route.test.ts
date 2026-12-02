// statewalker/cellb.dev#303: the image route, as Astro injects it (assets/endpoint/config.js):
// always, at the configured route or "/_image", with the project's endpoint or Astro's own
// generic one. Before, a project that set no endpoint got none, and its <Image> URLs answered 404.
import { describe, expect, it } from "vitest";
import { imageEndpoint } from "../src/build.js";

describe("imageEndpoint", () => {
  it("serves /_image with Astro's generic endpoint when the project names none", () => {
    expect(imageEndpoint({})).toEqual({
      route: "/_image",
      entrypoint: "astro/assets/endpoint/generic",
    });
  });

  it("keeps the project's endpoint and route", () => {
    expect(imageEndpoint({ endpoint: { entrypoint: "emdash/image" } })).toEqual({
      route: "/_image",
      entrypoint: "emdash/image",
    });
    expect(imageEndpoint({ endpoint: { route: "/img" } })).toEqual({
      route: "/img",
      entrypoint: "astro/assets/endpoint/generic",
    });
  });
});
