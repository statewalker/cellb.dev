// The host tab: registers the origin's ServiceWorker and runs the Matrix project's shard in a
// Dedicated Worker (joinProjectShards). Matrix clients at this origin then reach the homeserver
// through the ServiceWorker, for as long as this tab stays open.
import type { WranglerConfig } from "@statewalker/cellb";
import { joinProjectShards } from "@statewalker/cellb/tabs";

const status = document.getElementById("status") as HTMLElement;
const say = (text: string) => (status.textContent = text);

async function serviceWorker(): Promise<ServiceWorker> {
  // One self-contained file at the origin's root (vite.sw.config.ts): a module ServiceWorker
  // cannot run Vite's dev modules, and at the root it controls the whole origin.
  await navigator.serviceWorker.register("/cellb-sw.js", { type: "module", scope: "/" });
  const reg = await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller)
    await new Promise((r) =>
      navigator.serviceWorker.addEventListener("controllerchange", r, { once: true }),
    );
  return reg.active as ServiceWorker;
}

async function built(path: string): Promise<Response> {
  const r = await fetch(`${import.meta.env.BASE_URL}app/${path}`);
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return r;
}

async function start() {
  say("Registering the ServiceWorker…");
  await serviceWorker();
  say("Loading the homeserver…");
  const config: WranglerConfig = await (await built("wrangler.json")).json();
  const bundle = await (await built("worker.js")).text();
  say(`Starting the homeserver (${(bundle.length / 1e6).toFixed(1)} MB of code)…`);
  await joinProjectShards({
    name: "matrix",
    shards: 1,
    spawn: () => new Worker(new URL("./shard-worker.ts", import.meta.url), { type: "module" }),
    config,
    code: { bundle },
    serviceWorker,
  });
  // The homeserver answers once its shard is up.
  for (;;) {
    const r = await fetch("/_matrix/client/versions").catch(() => undefined);
    if (r?.ok) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  say(`Running: the homeserver is served from this tab at ${location.origin}.`);
  document.body.dataset.ready = "true";
}

start().catch((e) => {
  document.body.dataset.error = String(e?.stack ?? e);
  say(`Failed: ${e?.stack ?? e}`);
});
