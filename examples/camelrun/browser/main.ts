// The page side: `window.__camel(message)` asks the Dedicated Worker that hosts CamelRun
// (app-worker.ts), which the browser test drives.
const worker = new Worker(new URL("./app-worker.ts", import.meta.url), { type: "module" });

(window as unknown as { __camel: (message: unknown) => Promise<unknown> }).__camel = (message) =>
  new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }) => (data.ok ? resolve(data.value) : reject(new Error(data.error)));
    worker.postMessage(message, [port2]);
  });
document.body.dataset.ready = "true";
