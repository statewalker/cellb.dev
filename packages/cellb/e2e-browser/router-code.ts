import { bundleWorkerForBrowser } from "../src/node.ts";
import { ROUTER_WORKER } from "../test/fragment-router.ts";

// The tests' router, bundled as every fragment's Worker is (statewalker/cellb.dev#447): the page
// harness adds it as the fragment host's ingress (`__joinFragments({ router })`).
let code: Promise<string> | undefined;
export const routerCode = (): Promise<string> => {
  code ??= bundleWorkerForBrowser(ROUTER_WORKER);
  return code;
};
