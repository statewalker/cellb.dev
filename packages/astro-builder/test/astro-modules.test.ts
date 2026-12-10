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

// Astro 7.5's content runtime imports two more virtual modules (`getCollectionsMetadata`, the
// `content` option, stored collections). The in-browser builder failed with "Could not resolve
// astro:collection-storage" until it wrote them as Astro does for a project without the
// experimental flags or storage drivers.
describe("Astro 7.5 content modules", () => {
  const load = (spec: string) => {
    const code = astroModule(spec, { root: "/", hasLiveConfig: false, image: {} });
    expect(code, spec).toBeTypeOf("string");
    return import(`data:text/javascript,${encodeURIComponent(code ?? "")}`);
  };

  it("writes astro:collections-metadata, disabled, with no collections", async () => {
    const mod = await load("astro:collections-metadata");
    expect({ enabled: mod.enabled, collections: mod.collections }).toEqual({
      enabled: false,
      collections: [],
    });
  });

  it("writes astro:collection-storage with no drivers and the content option off", async () => {
    const mod = await load("astro:collection-storage");
    expect({ contentOptionEnabled: mod.contentOptionEnabled, drivers: mod.default }).toEqual({
      contentOptionEnabled: false,
      drivers: [],
    });
  });
});
