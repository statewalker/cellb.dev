import { AsyncLocalStorage } from "node:async_hooks";
import { handle } from "./shared.js";

export { Alarmed } from "./shared.js";

const als = new AsyncLocalStorage();

export default {
  fetch: (request, env) =>
    handle(request, env, {
      // nodejs_als: node:async_hooks without nodejs_compat.
      "/als": () =>
        als.run("stored", async () => {
          await scheduler.wait(1);
          return Response.json({ store: als.getStore() ?? null });
        }),
    }),
};
