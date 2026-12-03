/**
 * Who may read which members' section.
 *
 * EmDash's roles are a ladder of editing rights (Subscriber 10 … Admin 50), not kinds of
 * members. Every member of the association is a Subscriber; which sections a member may read
 * is kept in the `members` collection (an email and its groups), which editors manage in the
 * admin like any other content. Staff (Contributor and up) can read every collection in the
 * admin anyway, so they read every section here too.
 */
import { getEmDashCollection } from "emdash";

type User = NonNullable<App.Locals["user"]>;

/** The sections: each is one collection, served under `/members/<name>/`, read by one group. */
export const SECTIONS = {
	board: {
		collection: "board_docs",
		group: "board",
		label: "Board",
		description: "Minutes and decisions of the board.",
	},
	volunteers: {
		collection: "volunteer_docs",
		group: "volunteers",
		label: "Volunteers",
		description: "Rotas and notes for the volunteers.",
	},
} as const;

export type SectionName = keyof typeof SECTIONS;

/** Contributor: the lowest role that edits content; below it, a member who only reads. */
export const STAFF_ROLE = 20;

export const isStaff = (user: User) => user.role >= STAFF_ROLE;

export function isSection(name: string | undefined): name is SectionName {
	return name !== undefined && Object.hasOwn(SECTIONS, name);
}

/** The groups of a user, from the published `members` entry of their email. */
export async function memberGroups(user: User): Promise<string[]> {
	const { entries } = await getEmDashCollection("members", {
		where: { email: user.email.toLowerCase() },
		limit: 1,
	});
	const groups = entries[0]?.data.groups;
	return Array.isArray(groups) ? groups.filter((g): g is string => typeof g === "string") : [];
}

/** Whether a user who is in `groups` may read `section`. */
export function canRead(user: User, groups: readonly string[], section: SectionName): boolean {
	return isStaff(user) || groups.includes(SECTIONS[section].group);
}
