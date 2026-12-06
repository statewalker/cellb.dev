// cellb.dev's old home page (the Astro site of apps/website, replaced by this site) registered
// its demo's ServiceWorker here, scope "/". A returning visitor's browser checks this script for
// updates: this version replaces the old worker, unregisters itself and reloads the open pages.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      await self.registration.unregister();
      for (const client of await self.clients.matchAll({ type: "window" }))
        client.navigate(client.url);
    })(),
  );
});
