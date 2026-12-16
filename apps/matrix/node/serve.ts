// `pnpm start`: the homeserver on CellB in Node. PORT (default 8008) and DATA (default
// ./data) set where it listens and where it keeps its state.
import { resolve } from "node:path";
import { startMatrixNode } from "./server.js";

const server = await startMatrixNode({
  port: Number(process.env.PORT ?? 8008),
  host: process.env.HOST ?? "127.0.0.1",
  data: resolve(process.env.DATA ?? "data"),
});
console.log(`Matrix homeserver on CellB (Node): ${server.url}`);
const stop = () => server.close().then(() => process.exit(0));
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
