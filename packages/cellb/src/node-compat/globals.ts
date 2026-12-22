/** Globals that nodejs_compat adds for user code in browsers (bundle-local). */
import { process } from "./process.js";

export { Buffer } from "buffer";
/**
 * The bundle's global `process` (`process`, `globalThis.process` and `self.process` read and
 * write it: `PROCESS_GLOBAL_DEFINES`), a writable property of the global object as on workerd,
 * while `node:process` stays the bundle's own process.
 */
export const __cellbProcessGlobal: { process: unknown } = { process };
