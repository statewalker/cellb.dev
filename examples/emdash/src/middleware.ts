/**
 * Members' sections, and what a member may reach of EmDash itself.
 *
 * EmDash's own middleware runs first (it is registered with `order: "pre"`), so
 * `locals.user` is the logged-in user, or undefined. Its checks stay as they are; this one
 * only takes away:
 *
 * - `/members/` needs a login, and `/members/<section>/` a group that may read it
 *   (`src/members/access.ts`). These pages are never cached: they differ per user.
 * - A member (a Subscriber) may not use EmDash's API beyond logging in, comments, media files
 *   and search: EmDash lets any logged-in user read every published entry of every collection
 *   through `/_emdash/api/content/…` (its `content:read` is a Subscriber's), which would hand
 *   a member the sections of other groups and the list of members.
 * - A member who opens the admin is sent to `/members/`: the admin is for staff.
 */
import { defineMiddleware } from "astro:middleware";
import { canRead, isSection, isStaff, memberGroups } from "./members/access";

/** EmDash's API a member may call: their own login and passkeys, comments, media, search. */
const MEMBER_API = [
	/^\/_emdash\/api\/auth\//,
	/^\/_emdash\/api\/comments\//,
	/^\/_emdash\/api\/media\/file\//,
	/^\/_emdash\/api\/search(\/suggest)?\/?$/,
	/^\/_emdash\/api\/health\/?$/,
];

/** The admin pages reached without a login (EmDash's own list): login, sign-up, invites. */
const OPEN_ADMIN_PAGES = /^\/_emdash\/admin\/(login|signup|invite\/accept)(\/|$)/;

const MEMBERS = /^\/members(?:\/([^/]+))?(?:\/|$)/;

export const onRequest = defineMiddleware(async (context, next) => {
	const { url, locals } = context;
	const user = locals.user;
	const path = url.pathname;

	if (user && !isStaff(user)) {
		if (path.startsWith("/_emdash/api/") && !MEMBER_API.some((re) => re.test(path))) {
			return Response.json(
				{ error: { code: "FORBIDDEN", message: "Members cannot use this API" } },
				{ status: 403 },
			);
		}
		if (path.startsWith("/_emdash/admin") && !OPEN_ADMIN_PAGES.test(path)) {
			return context.redirect("/members/");
		}
	}

	const members = MEMBERS.exec(path);
	if (!members) return next();

	if (!user) {
		const login = new URL("/_emdash/admin/login", url);
		login.searchParams.set("redirect", path + url.search);
		return context.redirect(login.pathname + login.search);
	}
	const section = members[1];
	if (section !== undefined) {
		if (!isSection(section)) return context.rewrite("/404");
		if (!canRead(user, await memberGroups(user), section)) {
			const page = await context.rewrite("/no-access");
			const headers = new Headers(page.headers);
			headers.set("Cache-Control", "private, no-store");
			return new Response(page.body, { status: 403, headers });
		}
	}
	const response = await next();
	response.headers.set("Cache-Control", "private, no-store");
	return response;
});
