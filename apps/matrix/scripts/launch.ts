// `pnpm matrix [node|browser]`: starts the Matrix homeserver on CellB and serves the browser
// client (browser/client.html) already pointed at it, then prints the URLs to open.
//
//   node     CellB in Node (http://localhost:8008) and the client, its homeserver that server.
//   browser  CellB in a browser tab: builds the browser installation if it is missing, serves
//            the host page (which runs the homeserver; keep it open) and the client.
//
// Options: --port N (the pages, default 5173), --hs-port N (node: the homeserver, default 8008),
// --data DIR (node: its state, default ./data), --rebuild (browser: build again), --open (open
// the URLs in the system's browser). Ctrl-C stops everything.
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createServer } from "vite";
import { startMatrixNode } from "../node/server.js";

const app = join(import.meta.dirname, "..");
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: "string", default: "5173" },
    "hs-port": { type: "string", default: "8008" },
    data: { type: "string", default: "data" },
    rebuild: { type: "boolean", default: false },
    open: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});
const mode = positionals[0] ?? "node";
if (values.help || !["node", "browser"].includes(mode)) {
  console.log(
    "Usage: pnpm matrix [node|browser] [--port N] [--hs-port N] [--data DIR] [--rebuild] [--open]",
  );
  process.exit(values.help ? 0 : 1);
}

const stops: (() => Promise<unknown>)[] = [];
const stop = async () => {
  for (const s of stops.reverse()) await s().catch(() => {});
  process.exit(0);
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

let homeserver: string | undefined;
if (mode === "node") {
  const server = await startMatrixNode({
    port: Number(values["hs-port"]),
    host: "127.0.0.1",
    data: resolve(values.data),
  });
  stops.push(() => server.close());
  homeserver = server.url;
} else if (
  values.rebuild ||
  // Both outputs of build-browser.ts: an interrupted build leaves the first without the second.
  !existsSync(join(app, "dist/cellb/worker.js")) ||
  !existsSync(join(app, "dist/cellb-sw.js"))
) {
  console.log("Building the browser installation (dist/cellb, dist/cellb-sw.js)…");
  execFileSync(
    process.execPath,
    [join(app, "node_modules/tsx/dist/cli.mjs"), "scripts/build-browser.ts"],
    {
      cwd: app,
      stdio: "inherit",
    },
  );
}

// The pages: the client, and in browser mode the host page and the ServiceWorker. A browser
// grants ServiceWorkers to http://localhost (a secure context), so the pages are served there.
const vite = await createServer({
  configFile: join(app, "browser/vite.config.ts"),
  server: { port: Number(values.port), strictPort: true, host: "localhost" },
  logLevel: "warn",
});
await vite.listen();
stops.push(() => vite.close());
const address = vite.httpServer?.address();
const port = typeof address === "object" && address ? address.port : Number(values.port);
const pages = `http://localhost:${port}/__cellb/`;

const client = homeserver
  ? `${pages}client.html?hs=${encodeURIComponent(homeserver)}`
  : `${pages}client.html`;
const urls = homeserver ? [client] : [pages, client];
console.log(
  homeserver
    ? `Matrix homeserver on CellB (Node): ${homeserver}\nMatrix client: ${client}`
    : `Host tab (runs the homeserver on CellB; open it first and keep it open): ${pages}\nMatrix client: ${client}`,
);
console.log("Ctrl-C stops.");

if (values.open)
  for (const url of urls) {
    const opener =
      process.platform === "darwin"
        ? "open"
        : process.platform === "win32"
          ? "explorer"
          : "xdg-open";
    spawn(opener, [url], { stdio: "ignore", detached: true })
      .on("error", () => console.warn(`Could not open ${url}: open it by hand.`))
      .unref();
  }
