// Adds to the installed CellB's `cloudflare:workers` the names workerd exports that Cloudflare OS
// imports and CellB lacks: RpcStub, RpcPromise, RpcProperty, ServiceStub (capnweb looks for them to
// pass workerd's native stubs), `restore` (persistent stubs) and `tracing` (as no-ops).
//
// A probe, not a fix: it patches node_modules so the CellB run gets past module loading and shows
// the next gap (#385). It adds only the names the installed CellB does not export. Idempotent; `--undo` restores the file.
// pnpm hard-links package files to its store, shared by every install of an identical file (other
// CellB versions, other projects), so the file is replaced (temp file + rename), never written in place.
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const MARK = "// --- examples/cloudflare-os probe shims";
const SHIMS = `${MARK}: names workerd exports that CellB lacks (scripts/cellb-shims.ts)
export { RpcStub, RpcPromise, RpcProperty, ServiceStub } from "../core/rpc-stub.js";
export const restore = Symbol.for("cloudflare.restore");
const noopSpan = { setAttribute() {}, setAttributes() {}, addEvent() {}, setStatus() {}, recordException() {}, end() {}, isRecording: () => false };
export const tracing = {
  enterSpan: (_name, fn, ...rest) => fn(noopSpan, ...rest),
  startActiveSpan: (_name, fn, ...rest) => (typeof fn === "function" ? fn(noopSpan, ...rest) : rest.at(-1)?.(noopSpan)),
  getActiveSpan: () => noopSpan,
};
`;

export function applyCellbShims(undo = false): string {
  const require = createRequire(import.meta.url);
  const dist = dirname(require.resolve("@statewalker/cellb"));
  const file = join(dist, "project", "cloudflare-workers.js");
  const backup = `${file}.orig`;
  if (!existsSync(backup)) copyFileSync(file, backup);
  const original = readFileSync(backup, "utf8");
  if (undo) {
    replaceFile(file, original);
    return file;
  }
  // Only names the installed CellB does not export yet.
  const missing = ["RpcStub", "restore", "tracing"].filter(
    (n) => !new RegExp(`export[^;]*\\b${n}\\b`).test(original),
  );
  replaceFile(file, missing.length ? `${original}\n${SHIMS}` : original);
  return file;
}

/** Writes a new file and renames it over `file`, so a hard link to the old content is left alone. */
export function replaceFile(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(
    `${process.argv.includes("--undo") ? "restored" : "shimmed"} ${applyCellbShims(process.argv.includes("--undo"))}`,
  );
}
