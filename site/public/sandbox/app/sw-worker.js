// CellB sandbox was served at /sandbox/app/ until it moved to https://sandbox.cellb.dev/, and its
// ServiceWorker, this script, controlled that path. A returning visitor's browser checks it for
// updates (a redirect would fail that check and keep the old worker): this version replaces the
// old worker, unregisters itself and reloads the open pages, which the host then redirects
// (site.json `redirects`: /sandbox/app/* → https://sandbox.cellb.dev/).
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
