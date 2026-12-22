// `host.close()` ends every WebSocket its Workers' code holds, whatever state the close handshake
// is in, so that the process can exit (statewalker/cellb.dev#579), as workerd closes its
// connections when it shuts down. A half-open socket (the client sent its close, and the
// hibernatable object never replies, as workerd's legacy hibernation manager does not by itself)
// kept its ports open, and the process alive, on Node and on Bun. Its client end now closes as a
// dropped connection does: close 1006, not clean.
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const bun = (() => {
  try {
    return execFileSync("bun", ["--version"], { encoding: "utf8" }) && "bun";
  } catch {
    return undefined;
  }
})();

/** Runs `command` until it exits by itself (killed after 30 s): its exit code and stdout lines. */
const run = (command: string, args: string[]) =>
  new Promise<{ code: number | null; out: string[] }>((resolve) => {
    const p = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    const timer = setTimeout(() => p.kill("SIGKILL"), 30_000);
    p.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, out: out.trim().split("\n") });
    });
  });

describe("P579 host.close() ends a half-open WebSocket, and the process exits", () => {
  const script = join(import.meta.dirname, "fixtures/half-open-exit.mjs");
  const exited = {
    code: 0,
    out: ["echo hi", "close 1006 WebSocket disconnected without sending Close frame. false"],
  };
  it("on Node", async () => {
    expect(await run(process.execPath, ["--no-warnings", script])).toEqual(exited);
  }, 60_000);
  // No Bun lane in CI: skipped where `bun` is missing.
  it.skipIf(!bun)(
    "on Bun",
    async () => {
      expect(await run("bun", [script])).toEqual(exited);
    },
    60_000,
  );
});
