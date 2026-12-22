import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemFilesApi } from "@statewalker/webrun-files-mem";
import { describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { workerNetwork } from "../src/core/network.js";
import { createProjectRuntime } from "../src/index.js";
import { bundleWorkerForBrowser, nodeSqliteOpener } from "../src/node.js";
import { systemClock } from "../src/ports.js";
import { compileCompatibilityFlags } from "../src/project/compatibility-flags.js";
import { KNOWN_COMPATIBILITY_FLAGS } from "../src/project/host-support.js";
import {
  deleteAllDeletesAlarm,
  hasNodeAls,
  hasNodeCompat,
  navigatorFlagsOf,
  populatesProcessEnv,
  type WranglerConfig,
  webSocketFlagsOf,
} from "../src/project/wrangler.js";
import { workersWebSocketWithin } from "../src/ws/server.js";

// workerd's compatibility flags, compiled from a project's date and flags as workerd compiles them
// (statewalker/cellb.dev#274): conformance/workerd-compat-flags-compiled.json holds what
// `Cloudflare.compatibilityFlags` had on in `workerd serve` for each configuration
// (conformance/record-compat-flags.ts).
const recorded = JSON.parse(
  readFileSync(join(__dirname, "../conformance/workerd-compat-flags-compiled.json"), "utf8"),
) as { cases: { date: string; flags: string[]; on: string[] }[] };

const config = (date: string, ...flags: string[]): WranglerConfig => ({
  compatibility_date: date,
  compatibility_flags: flags,
});

describe("P274 compatibility flags", () => {
  it.each(recorded.cases)("compiles $date $flags as workerd serve does", ({ date, flags, on }) => {
    expect([...compileCompatibilityFlags(date, flags)].sort()).toEqual([...on].sort());
  });

  it("turns nodejs_compat on from 2026-08-04, off with both no_ flags", () => {
    expect(hasNodeCompat(config("2026-08-03"))).toBe(false);
    expect(hasNodeCompat(config("2026-08-04"))).toBe(true);
    // nodejs_compat_v2 is on by date too: either turns Node.js compatibility on.
    expect(hasNodeCompat(config("2026-12-17", "no_nodejs_compat"))).toBe(true);
    expect(hasNodeCompat(config("2026-12-17", "no_nodejs_compat", "no_nodejs_compat_v2"))).toBe(
      false,
    );
    expect(hasNodeCompat(config("2021-01-01", "nodejs_compat_v2"))).toBe(true);
  });

  it("fills process.env only where nodejs_compat implies it (not nodejs_compat_v2 alone)", () => {
    expect(populatesProcessEnv(config("2025-04-01", "nodejs_compat"))).toBe(true);
    expect(populatesProcessEnv(config("2025-04-01", "nodejs_compat_v2"))).toBe(false);
    expect(populatesProcessEnv(config("2026-08-04"))).toBe(true);
  });

  it("gives WebSocketPair ends binaryType blob from 2026-03-17", () => {
    expect(webSocketFlagsOf(config("2026-03-16")).standardBinaryType).toBe(false);
    expect(webSocketFlagsOf(config("2026-03-17")).standardBinaryType).toBe(true);
    expect(
      webSocketFlagsOf(config("2026-12-17", "no_websocket_standard_binary_type"))
        .standardBinaryType,
    ).toBe(false);
  });

  it("starts new WebSocket() clients as the flag says, as workerd's", async () => {
    // A server sending one binary message to each client (loopback: the network allows it).
    const server = createServer();
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => ws.send(Uint8Array.of(1, 2, 3)));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    try {
      for (const [standard, binaryType] of [
        [true, "blob"],
        [false, "arraybuffer"],
      ] as const) {
        // An address the internet service refuses: the socket is made and fails, as workerd's.
        const Refused = workersWebSocketWithin(workerNetwork(), false, standard);
        expect(new Refused("ws://127.0.0.1:9/").binaryType).toBe(binaryType);
        const Client = workersWebSocketWithin(workerNetwork({ allow: ["local"] }), false, standard);
        const ws = new Client(url);
        expect(ws.binaryType).toBe(binaryType);
        const data = await new Promise<unknown>((resolve) =>
          ws.addEventListener("message", (e) => resolve((e as MessageEvent).data)),
        );
        expect(
          data instanceof ArrayBuffer ? "arraybuffer" : data instanceof Blob ? "blob" : data,
        ).toBe(binaryType);
        ws.close();
      }
    } finally {
      for (const c of wss.clients) c.terminate();
      wss.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("deletes a Durable Object's alarm on deleteAll() from 2026-02-24", () => {
    expect(deleteAllDeletesAlarm(config("2026-02-23"))).toBe(false);
    expect(deleteAllDeletesAlarm(config("2026-02-24"))).toBe(true);
    expect(deleteAllDeletesAlarm(config("2026-12-17", "delete_all_preserves_alarm"))).toBe(false);
    expect(deleteAllDeletesAlarm(config("2021-01-01", "delete_all_deletes_alarm"))).toBe(true);
  });

  it("gives node:async_hooks alone with nodejs_als", () => {
    expect(hasNodeAls(config("2024-01-01", "nodejs_als"))).toBe(true);
    expect(hasNodeAls(config("2024-01-01"))).toBe(false);
    expect(hasNodeAls(config("2024-01-01", "nodejs_als", "nodejs_compat"))).toBe(true);
  });

  it("gives workerd's navigator from 2022-03-21, with language from 2025-05-19", () => {
    expect(navigatorFlagsOf(config("2022-03-20"))).toEqual({ global: false, language: false });
    expect(navigatorFlagsOf(config("2022-03-21"))).toEqual({ global: true, language: false });
    expect(navigatorFlagsOf(config("2025-05-19"))).toEqual({ global: true, language: true });
    expect(
      navigatorFlagsOf(config("2026-12-17", "no_global_navigator", "disable_navigator_language")),
    ).toEqual({ global: false, language: false });
    expect(
      navigatorFlagsOf(config("2021-01-01", "global_navigator", "enable_navigator_language")),
    ).toEqual({ global: true, language: true });
  });

  it("reports a flag named both ways, which workerd refuses", async () => {
    const p = createProjectRuntime(
      { compatibility_flags: ["pedantic_wpt", "non_pedantic_wpt"] },
      { default: {} },
      { openSql: nodeSqliteOpener(), files: new MemFilesApi() },
    );
    expect(p.unsupported).toEqual([
      "compatibility_flags: mutually contradictory: pedantic_wpt vs non_pedantic_wpt (workerd refuses them)",
    ]);
    await p.runtime.close();
  });

  it("reports a date workerd serve refuses: not a date, after its newest, in the future", async () => {
    // Today, as the host's clock says (UTC): 2026-12-22, a minute before midnight.
    const clock = { ...systemClock, now: () => Date.UTC(2026, 11, 22, 23, 59) };
    const reported = async (compatibility_date: string) => {
      const p = createProjectRuntime(
        { compatibility_date },
        { default: {} },
        { openSql: nodeSqliteOpener(), files: new MemFilesApi(), clock },
      );
      await p.runtime.close();
      return p.unsupported;
    };
    // workerd 1.20261217.1's words (compile.rs `validate_date`), as `workerd serve` printed them.
    const future = (date: string) =>
      `compatibility_date: ${date} (workerd refuses it: Can't set compatibility date in the future: "${date}". Today's date (UTC) is "2026-12-22".)`;
    const tooNew = (date: string) =>
      `compatibility_date: ${date} (workerd refuses it: This Worker requires compatibility date "${date}", but the newest date supported by this server binary is "2026-12-31".)`;
    expect(await reported("2026-12-17")).toEqual([]);
    expect(await reported("2026-12-22")).toEqual([]);
    expect(await reported("2026-12-23")).toEqual([future("2026-12-23")]);
    expect(await reported("2027-01-01")).toEqual([tooNew("2027-01-01"), future("2027-01-01")]);
    for (const date of ["abc", "2026-13-01", "2026-12-1", "1999-12-31"])
      expect(await reported(date)).toEqual([
        `compatibility_date: ${date} (workerd refuses it: Invalid compatibility date: ${date})`,
      ]);
  });

  it("does not report the flags it honours, either way", async () => {
    for (const flag of [
      "no_nodejs_compat",
      "no_nodejs_compat_v2",
      "no_websocket_standard_binary_type",
      "global_navigator",
      "no_global_navigator",
      "enable_navigator_language",
      "disable_navigator_language",
      "nodejs_als",
      "no_nodejs_als",
      "handle_cross_request_promise_resolution",
      "no_handle_cross_request_promise_resolution",
    ]) {
      expect(KNOWN_COMPATIBILITY_FLAGS).toContain(flag);
      const p = createProjectRuntime(
        { compatibility_flags: [flag] },
        { default: {} },
        { openSql: nodeSqliteOpener(), files: new MemFilesApi() },
      );
      expect(p.unsupported).toEqual([]);
      await p.runtime.close();
    }
  });

  it("gives a browser bundle its host's navigator, else the realm's", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cellb-navigator-"));
    writeFileSync(
      join(dir, "index.js"),
      "export const probe = () => [navigator?.userAgent, globalThis.navigator === navigator];",
    );
    const code = await bundleWorkerForBrowser(join(dir, "index.js"));
    const g = globalThis as { __cellsGlobals?: object };
    const before = g.__cellsGlobals;
    const run = async (globals: object, n: number) => {
      g.__cellsGlobals = globals; // what a browser host installs (browser-host.ts)
      try {
        const source = Buffer.from(`${code}\n// ${n}`).toString("base64");
        return (await import(`data:text/javascript;base64,${source}`)).probe();
      } finally {
        g.__cellsGlobals = before;
      }
    };
    const workerd = { navigator: { userAgent: "Cloudflare-Workers" }, Navigator: undefined };
    expect(await run(workerd, 1)).toEqual(["Cloudflare-Workers", true]);
    expect(await run({}, 2)).toEqual([navigator.userAgent, true]);
  });
});
