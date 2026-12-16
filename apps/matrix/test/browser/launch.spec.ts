// `pnpm matrix node` and `pnpm matrix browser` (scripts/launch.ts), as a person runs them: the
// script starts, prints the client's URL, and in the browser that page registers a user, creates
// a room and sends a message, on the homeserver the script started.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";

const app = join(import.meta.dirname, "../..");
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

/** Starts the script; resolves with its printed URLs once it prints the client's. */
async function launch(mode: "node" | "browser") {
  const args = [
    join(app, "node_modules/tsx/dist/cli.mjs"),
    "scripts/launch.ts",
    mode,
    "--port",
    String(await freePort()),
    "--hs-port",
    String(await freePort()),
    "--data",
    mkdtempSync(join(tmpdir(), "matrix-launch-")),
  ];
  const child = spawn(process.execPath, args, { cwd: app, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  const urls = await new Promise<Record<string, string>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no client URL printed:\n${out}`)), 90_000);
    const read = (chunk: Buffer) => {
      out += chunk;
      const client = /^Matrix client: (\S+)$/m.exec(out)?.[1];
      if (!client) return;
      clearTimeout(timer);
      resolve({
        client,
        host: /^Host tab .*: (\S+)$/m.exec(out)?.[1] ?? "",
        homeserver: /^Matrix homeserver on CellB \(Node\): (\S+)$/m.exec(out)?.[1] ?? "",
      });
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", (code) => reject(new Error(`exited ${code}:\n${out}`)));
  });
  return { child, urls };
}

/** Ctrl-C, as a person stops it; resolves with the exit code. */
function stop(child: ChildProcess) {
  const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
  child.kill("SIGINT");
  return exited;
}

async function registerAndSend(page: Page, client: string, user: string) {
  await page.goto(client);
  await expect(page.locator("body[data-ready=true]")).toBeAttached();
  await expect(page.locator("#login-error")).toHaveText("");
  await page.fill("#user", user);
  await page.fill("#password", "correct horse battery");
  await page.getByRole("button", { name: "Register", exact: true }).click();
  await expect(page.locator("body[data-user]")).toBeAttached();
  await page.fill("#room-name", "Launched");
  await page.getByRole("button", { name: "Create room" }).click();
  await expect(page.locator("#room-title")).toHaveText("Launched");
  await page.fill("#composer", "sent from the launched client");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(
    page.locator(`#timeline .msg[data-status="sent"]`, {
      hasText: "sent from the launched client",
    }),
  ).toBeVisible();
}

test("pnpm matrix node: the client it prints uses the homeserver on CellB in Node", async ({
  page,
}) => {
  const { child, urls } = await launch("node");
  try {
    expect(urls.homeserver).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(new URL(urls.client).searchParams.get("hs")).toBe(urls.homeserver);
    await registerAndSend(page, urls.client, `launch-node-${Date.now().toString(36)}`);
  } finally {
    expect(await stop(child)).toBe(0);
  }
});

test("pnpm matrix browser: the host tab runs the homeserver, the client it prints uses it", async ({
  context,
  page,
}) => {
  const { child, urls } = await launch("browser");
  try {
    // Before the host tab is open, the client says what to do.
    const early = await context.newPage();
    await early.goto(urls.client);
    await expect(early.locator("#login-error")).toContainText("Open the host tab");
    await early.close();

    await page.goto(urls.host);
    await expect(page.locator("body[data-ready=true]")).toBeAttached({ timeout: 120_000 });
    await registerAndSend(
      await context.newPage(),
      urls.client,
      `launch-browser-${Date.now().toString(36)}`,
    );
  } finally {
    expect(await stop(child)).toBe(0);
  }
});
