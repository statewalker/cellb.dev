/// <reference lib="webworker" />
// The origin's router: every request outside /__cellb/ (the host page, the client page and
// their modules) goes to the Matrix project, with its URL unchanged, as on its own Cloudflare
// route: a client at this origin calls `/_matrix/client/…` and the host tab's shard answers.
import { installProjectRouter } from "@statewalker/cellb/tabs";

declare const self: ServiceWorkerGlobalScope;
self.addEventListener("install", () => void self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
installProjectRouter(self, {
  basePath: "/__cellb/projects/",
  root: {
    name: "matrix",
    passthrough: ["/__cellb/", "/cellb-sw.js"],
    hostPage: "/__cellb/",
  },
});
