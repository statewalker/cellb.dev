// The tests' own router (statewalker/cellb.dev#447): the engine routes no URL path, so the suites
// that reach fragments at `…/fragments/<id>/…` add this ingress fragment, client code like any
// Worker (test/fixtures/fragments/router/worker.js). It sends `…/fragments/<id>/<path>` to
// fragment `id` through a service binding, at `/<path>` with the query kept, naming the fragment
// in `x-fragment-id` (the fixtures then reach their object by that name). A fragment that is not
// active answers 503 (the binding's ServiceUnavailableError), one it has no binding for 404.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { ROUTER, routerConfig } from "./fragment-router-config.js";

export { ROUTER, routerConfig };

/** The router's Worker: its source file. */
export const ROUTER_WORKER = join(import.meta.dirname, "fixtures/fragments/router/worker.js");

/** The router as a project's sources, for `host.add(ROUTER, …)` on Node. */
export async function routerSource(ids: readonly string[]): Promise<MemFilesApi> {
  const files = new MemFilesApi();
  const encoder = new TextEncoder();
  await files.write("/worker.js", [encoder.encode(readFileSync(ROUTER_WORKER, "utf8"))]);
  await files.write("/wrangler.json", [encoder.encode(JSON.stringify(routerConfig(ids)))]);
  return files;
}

/** Adds the router for fragments `ids` to a Node fragment host whose ingress is `ROUTER`. */
export async function addRouter(
  host: { add(id: string, source: MemFilesApi): Promise<unknown> },
  ids: readonly string[],
): Promise<void> {
  await host.add(ROUTER, await routerSource(ids));
}
