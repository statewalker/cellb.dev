// A browser Matrix client (browser/client.html, matrix-js-sdk) uses each installation of the
// homeserver, through its UI, as two users in two tabs: register, create a room with an invite,
// accept it, send and receive messages over /sync, then log in again in a new tab and read the
// history. Once against CellB running in this browser (a host tab), once against CellB in Node.
import { type BrowserContext, expect, type Page, test } from "@playwright/test";

const run = Date.now().toString(36);

async function openClient(context: BrowserContext, hs?: string): Promise<Page> {
  const page = await context.newPage();
  page.on("pageerror", (e) => console.error(`[page error] ${e.message}`));
  await page.goto(`/__cellb/client.html${hs ? `?hs=${encodeURIComponent(hs)}` : ""}`);
  await expect(page.locator("body[data-ready=true]")).toBeAttached();
  return page;
}

async function signIn(page: Page, how: "Register" | "Log in", user: string, password: string) {
  await page.fill("#user", user);
  await page.fill("#password", password);
  await page.getByRole("button", { name: how, exact: true }).click();
  await expect(
    page.locator("body[data-user]").or(page.locator("#login-error:not(:empty)")),
  ).toBeAttached();
  await expect(page.locator("#login-error")).toHaveText("");
  await expect(page.locator("#app")).toBeVisible();
  return (await page.locator("body").getAttribute("data-user")) as string;
}

async function send(page: Page, text: string) {
  await page.fill("#composer", text);
  await page.getByRole("button", { name: "Send" }).click();
}

const message = (page: Page, sender: string, text: string) =>
  page.locator(`#timeline .msg[data-sender="${sender}"]`, { hasText: text });

async function scenario(context: BrowserContext, hs: string | undefined, label: string) {
  const password = "correct horse battery";
  const alice = await openClient(context, hs);
  const bob = await openClient(context, hs);

  // Register two users, each in their own tab.
  const aliceId = await test.step("register alice", () =>
    signIn(alice, "Register", `alice-${label}-${run}`, password));
  const bobId = await test.step("register bob", () =>
    signIn(bob, "Register", `bob-${label}-${run}`, password));
  expect(aliceId).toMatch(/^@alice-.+:localhost$/);
  expect(bobId).toMatch(/^@bob-.+:localhost$/);

  // Alice creates a room and invites Bob; the invite reaches Bob's client through /sync.
  const room = `Room on ${label}`;
  await test.step("alice creates a room and invites bob", async () => {
    await alice.fill("#room-name", room);
    await alice.fill("#room-invite", bobId);
    await alice.getByRole("button", { name: "Create room" }).click();
    await expect(alice.locator("#room-title")).toHaveText(room);
  });
  await test.step("bob sees the invite and joins", async () => {
    const invite = bob.locator('#rooms li[data-membership="invite"]');
    await expect(invite).toHaveCount(1);
    await invite.getByRole("button", { name: "Join" }).click();
    await expect(bob.locator('#rooms li[data-membership="join"]')).toHaveCount(1);
    await expect(bob.locator("#room-title")).toHaveText(room);
  });

  // Messages both ways, each received by the other tab's /sync.
  await test.step("alice sends, bob receives", async () => {
    await send(alice, `hello from alice on ${label}`);
    await expect(message(bob, aliceId, `hello from alice on ${label}`)).toBeVisible();
  });
  await test.step("bob replies, alice receives", async () => {
    await send(bob, `hi alice, bob here on ${label}`);
    await expect(message(alice, bobId, `hi alice, bob here on ${label}`)).toBeVisible();
    await expect(message(alice, aliceId, `hello from alice on ${label}`)).toHaveAttribute(
      "data-status",
      "sent",
    );
  });

  // A new tab logs in with the password and gets the room and its history from the initial sync.
  await test.step("alice logs in again in a new tab and reads the history", async () => {
    const again = await openClient(context, hs);
    expect(await signIn(again, "Log in", `alice-${label}-${run}`, password)).toBe(aliceId);
    const joined = again.locator('#rooms li[data-membership="join"]');
    await expect(joined).toHaveCount(1);
    await joined.click();
    await expect(message(again, aliceId, `hello from alice on ${label}`)).toBeVisible();
    await expect(message(again, bobId, `hi alice, bob here on ${label}`)).toBeVisible();
  });
}

test("the Matrix client uses the homeserver on CellB in this browser", async ({
  context,
  page,
}) => {
  // The host tab runs the homeserver; the client tabs reach it at this origin.
  page.on("console", (m) => {
    if (m.type() === "error" || /error|Error/.test(m.text()))
      console.log(`[host] ${m.text().slice(0, 500)}`);
  });
  await page.goto("/__cellb/");
  await expect(page.locator("body[data-ready=true]")).toBeAttached({ timeout: 120_000 });
  expect(await page.locator("body").getAttribute("data-error")).toBeNull();
  await scenario(context, undefined, "browser");
});

test("the Matrix client uses the homeserver on CellB in Node", async ({ context }) => {
  await scenario(context, `http://127.0.0.1:${process.env.MATRIX_NODE_PORT}`, "node");
});
