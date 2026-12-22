/** Globals that nodejs_compat adds for user code in browsers (bundle-local). */
import { process as bundleProcess } from "./process.js";

export { Buffer } from "buffer";
export const process = bundleProcess;

/**
 * Worker code's `globalThis.process` and `self.process` (browser-bundle.ts's `define`s): the
 * bundle's `process`, as on workerd, where `globalThis.process === process`; once assigned, the
 * value assigned, as a property of the global object.
 */
export const __cellbNodeGlobals = {
  get process(): unknown {
    return bundleProcess;
  },
  set process(value: unknown) {
    Object.defineProperty(this, "process", {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  },
};
