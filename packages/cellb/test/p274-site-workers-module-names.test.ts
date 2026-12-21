import { describe, expect, it } from "vitest";
import * as workersModule from "../src/project/cloudflare-workers.js";
import { WORKERS_MODULE_NAMES } from "../src/project/site-loader.js";

// A project on a site imports `cloudflare:workers` through the site's `~deps` proxy, which
// exports exactly WORKERS_MODULE_NAMES: a name missing there is undefined to a namespace import
// (`import * as cf from "cloudflare:workers"; cf.restore`), as it was for workers-module in Chromium.
describe("cloudflare:workers on a site", () => {
  it("exports every name of cellb's cloudflare:workers", () => {
    const names = Object.keys(workersModule).filter((n) => n !== "ABORT_ISOLATE");
    expect(names.filter((n) => !WORKERS_MODULE_NAMES.includes(n))).toEqual([]);
    for (const n of ["env", "exports", "waitUntil"]) expect(WORKERS_MODULE_NAMES).toContain(n);
  });
});
