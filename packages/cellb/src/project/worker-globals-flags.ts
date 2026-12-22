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
  largeWebSocketMessages: false,
};

/** The flags of `config`, compiled as workerd compiles them (compatibilityFlagOn). */
export function workerGlobalsFlagsOf(config: WranglerConfig): WorkerGlobalsFlags {
  return {
    autoReplyToClose: webSocketFlagsOf(config).autoReplyToClose,
    udpIngress: socketFlagsOf(config).udpIngress,
    importScripts: !compatibilityFlagOn(config, "no_global_importscripts"),
    largeWebSocketMessages: webSocketFlagsOf(config).largeMessages,
  };
}

/** The source of "cellb:globals-flags" for a bundle with `flags`. */
export function globalsFlagsModuleSource(flags: WorkerGlobalsFlags | undefined): string {
  return `export const globalsFlags = ${JSON.stringify(flags ?? NEW_PROJECT_GLOBALS_FLAGS)};`;
}
