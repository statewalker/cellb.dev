import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";
import { handle } from "./shared.js";

export { Alarmed } from "./shared.js";

const als = new AsyncLocalStorage();

export default {
  fetch: (request, env) =>
    handle(request, env, {
      // nodejs_compat by date: node:*, and process.env holding the text vars (implied from 2025-04-01).
      "/node": () =>
        Response.json({
          buffer: Buffer.from("hi").toString("base64"),
          env: process.env.GREETING ?? null,
        }),
      "/als": () =>
        als.run("stored", async () => {
          await scheduler.wait(1);
          return Response.json({ store: als.getStore() ?? null });
        }),
    }),
};
