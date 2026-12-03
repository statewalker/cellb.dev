// The page side: starts the Dedicated Worker that hosts the app and offers `window.__app`, which
// the browser test drives.

type Reply = { ok: true; value?: unknown } | { ok: false; error: string };

let worker: Worker | undefined;

function call(message: unknown): Promise<unknown> {
  if (!worker) throw new Error("start the app first");
  const channel = new MessageChannel();
  const done = new Promise<unknown>((resolve, reject) => {
    channel.port1.onmessage = (e) => {
      const reply = e.data as Reply;
      if (reply.ok) resolve(reply.value);
      else reject(new Error(reply.error));
    };
  });
  worker.postMessage(message, [channel.port2]);
  return done;
}

const app = {
  /** Loads the app in a new worker; `data` names its OPFS storage (the same name: a restart). */
  start(data: string) {
    worker?.terminate();
    worker = new Worker(new URL("./app-worker.ts", import.meta.url), { type: "module" });
    return call({ type: "start", data });
  },
  rpc: (path: string, args?: unknown) => call({ type: "rpc", path, args }),
  live: (text: string) => call({ type: "live", text }),
  /** Closes the app (its storage stays) and the worker, as when the tab goes away. */
  async stop() {
    if (!worker) return;
    await call({ type: "stop" });
    worker.terminate();
    worker = undefined;
  },
};

(window as unknown as { __app: typeof app }).__app = app;
document.body.dataset.ready = "true";
