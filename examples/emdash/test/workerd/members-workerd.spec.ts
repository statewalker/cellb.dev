import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";
import { addAuthenticator, setupSite } from "../static/admin-flow.ts";
import { config, errorsOf, freePort, root, stop, type Wrangler, wranglerDev } from "./wrangler.ts";

// The members' sections (src/middleware.ts, src/members/access.ts, src/pages/members/) on
// workerd: an admin sets the site up, lists three members in the `members` collection and
// invites them as Subscribers; each accepts the invite with a passkey of their own. Then every
// way in is tried as an anonymous visitor, as each member and as the admin: the pages, EmDash's
// content API, the admin, search, the sitemap and the feed. Screenshots go to
// screenshots/members/.
const shots = join(root, "screenshots/members");
mkdirSync(shots, { recursive: true });
const shot = (page: Page, name: string, fullPage = false) =>
  page.screenshot({ path: join(shots, `${name}.png`), fullPage });

const BOARD_DOC = "/members/board/minutes-november";
const VOLUNTEER_DOC = "/members/volunteers/rota-december";
const MEMBERS = [
  { name: "Alice", email: "alice@example.com", groups: ["board"] },
  { name: "Bob", email: "bob@example.com", groups: ["volunteers"] },
  { name: "Carol", email: "carol@example.com", groups: [] },
] as const;

/** A request with the context's cookies, redirects not followed. */
async function get(context: BrowserContext, url: string) {
  const r = await context.request.get(url, { maxRedirects: 0 });
  return {
    status: r.status(),
    location: r.headers().location,
    cache: r.headers()["cache-control"],
    body: await r.text(),
  };
}

/** EmDash's API, called from `page` as its admin does (with its CSRF header). */
async function api(page: Page, method: string, path: string, body?: unknown) {
  return page.evaluate(
    async ([method, path, body]) => {
      const r = await fetch(path as string, {
        method: method as string,
        headers: { "Content-Type": "application/json", "X-EmDash-Request": "1" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, json: await r.json().catch(() => null) };
    },
    [method, path, body] as const,
  );
}

async function newMemberContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ viewport: { width: 1280, height: 860 } });
}

test("members' sections on workerd: who reads what, through every way in", async ({
  browser,
  context,
}) => {
  if (!existsSync(config)) throw new Error("run `pnpm build` first");
  const persist = mkdtempSync(join(tmpdir(), "emdash-members-"));
  const port = await freePort();
  const origin = `http://localhost:${port}`;
  const t0 = Date.now();
  const log = (m: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
  const server: Wrangler = await wranglerDev(port, persist);
  const contexts: BrowserContext[] = [];
  try {
    // The admin sets the site up (the seed brings the members, board_docs and volunteer_docs
    // collections and one document in each section).
    const admin = await context.newPage();
    await setupSite(context, admin, origin, {
      log,
      shot: (page, name, full) => shot(page, `admin-${name}`, full),
      title: "Garden Association",
      tagline: "Members' sections on EmDash",
    });

    // The admin lists the members and their groups, as an editor would in the admin.
    const ids: Record<string, string> = {};
    for (const m of MEMBERS) {
      const created = await api(admin, "POST", "/_emdash/api/content/members", {
        data: { title: m.name, email: m.email, groups: m.groups },
      });
      expect(created.status, JSON.stringify(created.json)).toBeLessThan(300);
      const id = created.json.data.item.id;
      ids[m.name] = id;
      const published = await api(admin, "POST", `/_emdash/api/content/members/${id}/publish`, {});
      expect(published.status, JSON.stringify(published.json)).toBeLessThan(300);
    }
    await admin.goto(`${origin}/_emdash/admin/content/members`);
    await admin
      .getByRole("button", { name: "Get Started" })
      .click({ timeout: 30_000 })
      .catch(() => {}); // the first sign-in's welcome
    await expect(admin.getByRole("dialog")).toHaveCount(0);
    await expect(admin.getByText("Alice").first()).toBeVisible();
    await shot(admin, "01-admin-members");
    await admin.goto(`${origin}/_emdash/admin/content/members/${ids.Alice}`);
    await expect(admin.getByLabel(/^Email/)).toHaveValue("alice@example.com", { timeout: 30_000 });
    await admin.waitForTimeout(500);
    await shot(admin, "01-admin-member-alice");
    log("members listed");

    // Each member is invited as a Subscriber (role 10) and accepts with a passkey.
    const members: Record<string, { context: BrowserContext; page: Page }> = {};
    for (const m of MEMBERS) {
      const invite = await api(admin, "POST", "/_emdash/api/auth/invite", {
        email: m.email,
        role: 10,
      });
      expect(invite.status, JSON.stringify(invite.json)).toBe(200);
      const url = new URL(invite.json.data.inviteUrl);
      const mc = await newMemberContext(browser);
      contexts.push(mc);
      const page = await mc.newPage();
      await addAuthenticator(mc, page);
      await page.goto(`${origin}${url.pathname}${url.search}`);
      await expect(page.getByText("You've been invited!")).toBeVisible({ timeout: 60_000 });
      await expect(page.getByText("joining as SUBSCRIBER")).toBeVisible();
      await page.getByLabel(/Your name/).fill(m.name);
      await page.getByRole("button", { name: /passkey/i }).click();
      await expect(page.getByText("Passkey created")).toBeVisible({ timeout: 60_000 });
      await shot(page, `02-invite-${m.name.toLowerCase()}`);
      // The invite's last button opens the admin, which sends a member to /members/.
      await page.getByRole("button", { name: "Open the dashboard" }).click();
      await page.waitForURL(`${origin}/members/`, { timeout: 60_000 });
      log(`${m.name} accepted`);
      members[m.name] = { context: mc, page };
    }

    // What each one reaches. Pages: status of the board's and volunteers' documents.
    const anonymous = await newMemberContext(browser);
    contexts.push(anonymous);
    const expected: [who: string, ctx: BrowserContext, board: number, volunteers: number][] = [
      ["Alice", members.Alice.context, 200, 403],
      ["Bob", members.Bob.context, 403, 200],
      ["Carol", members.Carol.context, 403, 403],
      ["admin", context, 200, 200],
    ];
    for (const [who, ctx, board, volunteers] of expected) {
      const b = await get(ctx, `${origin}${BOARD_DOC}`);
      const v = await get(ctx, `${origin}${VOLUNTEER_DOC}`);
      expect([who, b.status, v.status]).toEqual([who, board, volunteers]);
      for (const r of [b, v]) if (r.status === 200) expect(r.cache).toBe("private, no-store");
      expect(b.body.includes("budget for next year")).toBe(board === 200);
      expect(v.body.includes("the front desk")).toBe(volunteers === 200);
    }
    log("pages checked");

    // The anonymous visitor is sent to EmDash's login, which brings them back afterwards.
    for (const path of ["/members/", BOARD_DOC]) {
      const r = await get(anonymous, `${origin}${path}`);
      expect(r.status).toBe(302);
      expect(r.location).toBe(`/_emdash/admin/login?redirect=${encodeURIComponent(path)}`);
    }

    // EmDash's content API, which would hand any logged-in user every collection.
    for (const [who, ctx, status] of [
      ["anonymous", anonymous, 401],
      ["Alice", members.Alice.context, 403],
      ["Carol", members.Carol.context, 403],
      ["admin", context, 200],
    ] as const) {
      for (const collection of ["board_docs", "volunteer_docs", "members"]) {
        const r = await get(ctx, `${origin}/_emdash/api/content/${collection}`);
        expect([who, collection, r.status]).toEqual([who, collection, status]);
      }
    }
    log("content API checked");

    // A member who opens the admin lands on the members' page.
    const alice = members.Alice.page;
    await alice.goto(`${origin}/_emdash/admin`);
    await expect(alice).toHaveURL(`${origin}/members/`);
    await expect(alice.getByRole("link", { name: "Board" })).toBeVisible();
    await expect(alice.getByRole("link", { name: "Volunteers" })).toHaveCount(0);
    await shot(alice, "03-members-alice");
    await members.Carol.page.goto(`${origin}/members/`);
    await expect(members.Carol.page.getByText("No section is open to you yet")).toBeVisible();
    await shot(members.Carol.page, "04-members-carol");
    await alice.goto(`${origin}${BOARD_DOC}`);
    await expect(alice.getByRole("heading", { name: "Board minutes, November" })).toBeVisible();
    await shot(alice, "05-board-doc-alice", true);
    await members.Bob.page.goto(`${origin}${BOARD_DOC}`);
    await expect(
      members.Bob.page.getByRole("heading", { name: "This section is for another group" }),
    ).toBeVisible();
    await shot(members.Bob.page, "06-board-doc-bob");

    // Nothing of the sections in search, the sitemap or the feed, logged in or not.
    for (const [who, ctx] of [
      ["anonymous", anonymous],
      ["Alice", members.Alice.context],
    ] as const) {
      const search = await get(ctx, `${origin}/_emdash/api/search?q=minutes`);
      expect([who, search.status]).toEqual([who, 200]);
      expect(search.body).not.toContain("Board minutes");
      for (const path of ["/sitemap.xml", "/rss.xml"]) {
        const r = await get(ctx, `${origin}${path}`);
        expect(r.body).not.toMatch(/members\/|Board minutes|Volunteer rota/);
      }
    }
    log("search, sitemap, feed checked");

    // Logged out, Alice follows a link to the board's document: login, then back to it.
    await alice.goto(`${origin}/members/`);
    await alice.getByRole("button", { name: "Log out" }).click();
    await alice.waitForURL(`${origin}/`);
    await alice.goto(`${origin}${BOARD_DOC}`);
    await alice.waitForURL(/\/_emdash\/admin\/login/);
    await shot(alice, "07-login-alice");
    await alice
      .getByRole("button", { name: /passkey/i })
      .first()
      .click();
    await alice.waitForURL(`${origin}${BOARD_DOC}`, { timeout: 60_000 });
    await expect(alice.getByRole("heading", { name: "Board minutes, November" })).toBeVisible();
    log("login round trip");

    expect(errorsOf(server)).toEqual([]);
  } catch (err) {
    console.log(server.output.join("").slice(-4000));
    for (const c of [context, ...contexts])
      for (const [i, p] of c.pages().entries())
        await p
          .screenshot({
            path: join(shots, `failed-${contexts.indexOf(c)}-${i}.png`),
            timeout: 10_000,
          })
          .catch(() => {});
    throw err;
  } finally {
    for (const c of contexts) await c.close().catch(() => {});
    await stop(server).catch(() => {});
    rmSync(persist, { recursive: true, force: true });
  }
});
