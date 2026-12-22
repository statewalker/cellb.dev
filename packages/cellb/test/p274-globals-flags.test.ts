import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { createProjectRuntime } from "../src/index.js";
import { nodeSqliteOpener } from "../src/node.js";
import { KNOWN_COMPATIBILITY_FLAGS } from "../src/project/host-support.js";
import { workerGlobalsFlagsOf } from "../src/project/worker-globals-flags.js";
import { socketFlagsOf, type WranglerConfig, webSocketFlagsOf } from "../src/project/wrangler.js";
import { webSocketPairClass } from "../src/ws/server.js";

// The compatibility flags that shape the globals Worker code sees (worker-globals-flags.ts), by
// date and by flag as workerd compiles them (statewalker/cellb.dev#274). The conformance
// scenarios (ws-auto-reply*, …) compare the behaviour with `workerd serve`.
const config = (date: string, ...flags: string[]): WranglerConfig => ({
  compatibility_date: date,
  compatibility_flags: flags,
});

/**
 * The flags CellB reports for a project of the pinned release's date with `flags` (not the lines
 * about the later-dated flags it always behaves as on, which every such project gets).
 */
async function reported(...flags: string[]): Promise<string[]> {
  const p = createProjectRuntime(
    { compatibility_date: "2026-12-17", compatibility_flags: flags },
    { default: {} },
    { openSql: nodeSqliteOpener(), files: new MemFilesApi() },
  );
  try {
    return p.unsupported.filter((line) => !line.startsWith("compatibility_date: "));
  } finally {
    await p.runtime.close();
  }
}

describe("P274 the globals' compatibility flags", () => {
  it("replies to a close frame by itself from 2026-04-07 (web_socket_auto_reply_to_close)", () => {
    expect(webSocketFlagsOf(config("2026-04-06")).autoReplyToClose).toBe(false);
    expect(webSocketFlagsOf(config("2026-04-07")).autoReplyToClose).toBe(true);
    expect(
      webSocketFlagsOf(config("2026-04-06", "web_socket_auto_reply_to_close")).autoReplyToClose,
    ).toBe(true);
    expect(
      webSocketFlagsOf(config("2026-12-17", "web_socket_manual_reply_to_close")).autoReplyToClose,
    ).toBe(false);
    expect(workerGlobalsFlagsOf(config("2026-04-06")).autoReplyToClose).toBe(false);
  });

  it("makes a pair's ends half-open without web_socket_auto_reply_to_close", async () => {
    const flags = { standardBinaryType: true, pedanticWpt: false, reasonByteLimit: true };
    const states = async (autoReplyToClose: boolean) => {
      const Pair = webSocketPairClass({ ...flags, autoReplyToClose });
      const [client, server] = new Pair();
      client.accept();
      server.accept();
      const seen = new Promise((resolve) =>
        client.addEventListener("close", () => resolve(client.readyState)),
      );
      server.close(1000);
      return seen;
    };
    expect(await states(true)).toBe(3);
    expect(await states(false)).toBe(2);
  });

  it("gives connect()'s sockets `protocol` from 2026-12-16 (udp_ingress)", () => {
    expect(socketFlagsOf(config("2026-12-15")).udpIngress).toBe(false);
    expect(socketFlagsOf(config("2026-12-16")).udpIngress).toBe(true);
    expect(socketFlagsOf(config("2026-12-15", "udp_ingress")).udpIngress).toBe(true);
    expect(socketFlagsOf(config("2026-12-17", "no_udp_ingress")).udpIngress).toBe(false);
    expect(workerGlobalsFlagsOf(config("2026-12-15")).udpIngress).toBe(false);
  });

  it("gives workerd's unimplemented importScripts before 2024-03-04 (no_global_importscripts)", () => {
    expect(workerGlobalsFlagsOf(config("2024-03-03")).importScripts).toBe(true);
    expect(workerGlobalsFlagsOf(config("2024-03-04")).importScripts).toBe(false);
    expect(
      workerGlobalsFlagsOf(config("2024-03-03", "no_global_importscripts")).importScripts,
    ).toBe(false);
    expect(workerGlobalsFlagsOf(config("2026-12-17", "global_importscripts")).importScripts).toBe(
      true,
    );
  });

  it("does not report the flags it honours", async () => {
    for (const flag of [
      "web_socket_manual_reply_to_close",
      "udp_ingress",
      "no_udp_ingress",
      "global_importscripts",
    ]) {
      expect(KNOWN_COMPATIBILITY_FLAGS).toContain(flag);
      expect(await reported(flag)).toEqual([]);
    }
  });
});
