import { PERFORMANCE_CLASS_NAMES } from "./workers-global-names.js";
import {
  compatibilityFlagOn,
  socketFlagsOf,
  type WranglerConfig,
  webSocketFlagsOf,
} from "./wrangler.js";

/**
 * What a project's compatibility flags make of the globals its Worker code sees, besides those
 * "cellb:compat" carries (workerd's, by date and by flag). One object per bundle: Node's bundles
 * read it from "cellb:globals-flags" (node-project.ts), the other hosts substitute the globals it
 * gives into `__cellsGlobals`.
 */
export interface WorkerGlobalsFlags {
  /**
   * `web_socket_auto_reply_to_close` (on from 2026-04-07): a WebSocketPair end that `accept()`
   * gives no `allowHalfOpen` replies to a close frame by itself (`CfWebSocket.autoReplyToClose`).
   */
  autoReplyToClose: boolean;
  /** `udp_ingress` (on from 2026-12-16): `connect()`'s sockets give `protocol` (cloudflare-sockets.ts). */
  udpIngress: boolean;
  /**
   * Not `no_global_importscripts` (on from 2024-03-04): the global scope has workerd's
   * unimplemented `importScripts` (workers-import-scripts.ts), else none.
   */
  importScripts: boolean;
  /**
   * `expose_global_message_channel` (on from 2025-08-15): the global scope has `MessageChannel`
   * and `MessagePort`, else neither.
   */
  messageChannel: boolean;
  /**
   * `enable_global_performance_classes` or `enable_nodejs_perf_hooks_module` (both implied by
   * nodejs_compat from 2026-03-17): the global scope has the Performance classes
   * (`PERFORMANCE_CLASS_NAMES`), else none.
   */
  performanceClasses: boolean;
  /**
   * `temporal` (on from 2026-12-01; `no_temporal`): the global scope has `Temporal` (the host's:
   * Chromium's, none on Node.js), else none.
   */
  temporal: boolean;
  /**
   * `enable_nodejs_global_timers` (implied by nodejs_compat from 2026-02-10): the global timers
   * return node:timers' `Timeout` objects, else numbers (core/workerd-timers.ts).
   */
  nodejsGlobalTimers: boolean;
  /**
   * `increase_websocket_message_size` (experimental): a WebSocketPair end takes messages of up
   * to 128 MiB from the network, not 32 MiB (`CfWebSocket.maxMessageSize`).
   */
  largeWebSocketMessages: boolean;
}

/** A new project's (no flags, the pinned release's date): code built without a config gets them. */
export const NEW_PROJECT_GLOBALS_FLAGS: WorkerGlobalsFlags = {
  autoReplyToClose: true,
  udpIngress: true,
  importScripts: false,
  messageChannel: true,
  performanceClasses: true,
  temporal: true,
  nodejsGlobalTimers: true,
  largeWebSocketMessages: false,
};

/** The flags of `config`, compiled as workerd compiles them (compatibilityFlagOn). */
export function workerGlobalsFlagsOf(config: WranglerConfig): WorkerGlobalsFlags {
  return {
    autoReplyToClose: webSocketFlagsOf(config).autoReplyToClose,
    udpIngress: socketFlagsOf(config).udpIngress,
    importScripts: !compatibilityFlagOn(config, "no_global_importscripts"),
    messageChannel: compatibilityFlagOn(config, "expose_global_message_channel"),
    performanceClasses:
      compatibilityFlagOn(config, "enable_global_performance_classes") ||
      compatibilityFlagOn(config, "enable_nodejs_perf_hooks_module"),
    temporal: compatibilityFlagOn(config, "temporal"),
    nodejsGlobalTimers: compatibilityFlagOn(config, "enable_nodejs_global_timers"),
    largeWebSocketMessages: webSocketFlagsOf(config).largeMessages,
  };
}

/**
 * The globals `flags` leave out of Worker code's global scope, each undefined, as a host gives
 * them in `__cellsGlobals` (so the realm's own are not read): `MessageChannel` and `MessagePort`
 * without `messageChannel`, the Performance classes without `performanceClasses`, `Temporal`
 * without `temporal` (statewalker/cellb.dev#584), and `EventCounts`, which workerd never has
 * (statewalker/cellb.dev#585).
 */
export function hiddenGlobalsOf(flags: WorkerGlobalsFlags): Record<string, undefined> {
  const names: string[] = ["EventCounts"];
  if (!flags.messageChannel) names.push("MessageChannel", "MessagePort");
  if (!flags.performanceClasses) names.push(...PERFORMANCE_CLASS_NAMES);
  if (!flags.temporal) names.push("Temporal");
  return Object.fromEntries(names.map((n) => [n, undefined]));
}

/** The source of "cellb:globals-flags" for a bundle with `flags`. */
export function globalsFlagsModuleSource(flags: WorkerGlobalsFlags | undefined): string {
  return `export const globalsFlags = ${JSON.stringify(flags ?? NEW_PROJECT_GLOBALS_FLAGS)};`;
}
