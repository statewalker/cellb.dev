// statewalker/cellb.dev#298: `astro:assets`' imageConfig is the project's `image` config with
// Astro's defaults applied. Without `endpoint.route` ("/_image"), the image service built
// `?href=…` URLs with no path, so an <Image> in a built site loaded the page itself, not the image.
import { describe, expect, it } from "vitest";
import { astroModule } from "../src/astro-modules.js";

const imageConfigOf = (image: Record<string, unknown>) => {
  const code = astroModule("astro:assets", { root: "/", hasLiveConfig: false, image }) ?? "";
  const json = /export const imageConfig = (\{.*\});/.exec(code)?.[1];
  return JSON.parse(json ?? "null") as { endpoint?: { route?: string; entrypoint?: string } };
};

describe("astro:assets imageConfig", () => {
  it("gives an endpoint without a route Astro's default route", () => {
    expect(imageConfigOf({ endpoint: { entrypoint: "emdash/image-endpoint" } }).endpoint).toEqual({
      route: "/_image",
      entrypoint: "emdash/image-endpoint",
    });
  });

  it("gives a config without an endpoint the default route", () => {
    expect(imageConfigOf({}).endpoint?.route).toBe("/_image");
  });

  it("keeps a route the project sets", () => {
    expect(imageConfigOf({ endpoint: { route: "/img" } }).endpoint?.route).toBe("/img");
  });
});
