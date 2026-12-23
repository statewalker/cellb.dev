// nodejs_compat for the in-browser module server: the polyfill modules as registry entries
// (imported here so the browser bundler includes them in the worker that runs Worker code).
// An entry is the module's default export, carrying its named exports as properties: the
// module server's proxy serves the entry itself as `default` (so `import assert from
// "node:assert"` must be callable) and its keys as the named exports.
// First: `util` reads `process` while it loads (util-guard.ts). A side-effect import is never
// reordered, and the imports after it are evaluated after it.
import "./util-guard.js";
import assert from "assert";
import { Buffer } from "buffer";
import EventEmitter from "events";
import path from "path-browserify";
import util from "util";
import * as async_hooks from "./async_hooks.js";
import * as crypto from "./crypto.js";
import * as diagnostics_channel from "./diagnostics_channel.js";
import * as fs from "./fs.js";
import nodeModule from "./module.js";
import * as os from "./os.js";
import { process } from "./process.js";
import { releaseUtilGuard } from "./util-guard.js";
import * as zlib from "./zlib.js";

releaseUtilGuard();

const modules: Record<string, unknown> = {
  "node:assert": assert,
  "node:buffer": { Buffer, default: { Buffer } },
  "node:events": EventEmitter, // npm `events`: EventEmitter.EventEmitter, EventEmitter.once
  "node:path": { ...path, default: path },
  "node:util": { ...util, default: util },
  "node:crypto": { ...crypto },
  "node:async_hooks": { ...async_hooks },
  "node:process": process,
  "node:diagnostics_channel": { ...diagnostics_channel },
  "node:os": { ...os },
  "node:fs": { ...fs },
  "node:module": nodeModule,
  "node:zlib": { ...zlib },
};

/** Registry entries: each module under its `node:*` name (a provided name wins over
 *  webrun-modules' own polyfill), plus the Buffer/process globals. */
export const nodeRegistryEntries: Record<string, unknown> = {
  ...modules,
  Buffer,
  process,
};
