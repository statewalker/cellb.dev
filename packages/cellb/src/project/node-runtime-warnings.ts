/**
 * On Node, workerd's runtime warnings about Worker code (core/runtime-warnings.ts) go to
 * node:inspector's console: to the DevTools a `node --inspect` process (or thread) has attached,
 * and nowhere else, as workerd sends them to its inspector alone (statewalker/cellb.dev#601).
 */
import type * as inspector from "node:inspector";
import { setRuntimeWarningSink } from "../core/runtime-warnings.js";

/** Sends the runtime warnings of this realm (the process's, or a thread's) to its inspector. */
export function warnThroughInspector(): void {
  let console: inspector.InspectorConsole | undefined;
  try {
    console = (process.getBuiltinModule("node:inspector") as typeof inspector).console;
  } catch {
    // A Node built without the inspector: no DevTools to tell.
  }
  if (!console) return;
  const warn = console.warn.bind(console);
  setRuntimeWarningSink((message) => warn(message));
}
