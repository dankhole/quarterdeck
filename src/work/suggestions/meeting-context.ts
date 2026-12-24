import type { WorkMeetingRelatedItem } from "../types.js";
import type { WorkStoredItem } from "../work-store.js";

const generic = new Set([
	"about",
	"catch",
	"daily",
	"discussion",
	"follow",
	"meeting",
	"project",
	"quick",
	"review",
	"status",
	"sync",
	"team",
	"update",
	"weekly",
	"with",
	"work",
]);
const normalize = (value: string) => value.trim().toLowerCase();

function subjectWords(title: string) {
	return new Set(
		(
			title
				.slice(0, 300)
				.toLowerCase()
				.match(/[\p{L}\p{N}]{4,}/gu) ?? []
		).filter((word) => !generic.has(word)),
	);
}

function identities({ item, subjects }: WorkStoredItem): Set<string> {
	const { facet } = item;
	return new Set(
		[
			...subjects.people,
			subjects.author,
			...item.messages.flatMap(({ author, authorId, fromMe }) => (fromMe ? [] : [author, authorId])),
			...(facet.source === "outlook" ? [facet.from?.address, facet.organizer] : []),
		].flatMap((value) => (value ? [normalize(value)] : [])),
	);
}

/** Rank related items locally; a match is a clue, not proof that an item is relevant. */
export function meetingContext(
	meeting: WorkStoredItem,
	records: readonly WorkStoredItem[],
	account: string,
): WorkMeetingRelatedItem[] {
	const invitePeople = identities(meeting);
	invitePeople.delete(normalize(account));
	invitePeople.delete("");
	const subject = subjectWords(meeting.item.title);
	return records
		.flatMap((record) => {
			const { item } = record;
			if (
				item.id === meeting.item.id ||
				item.profileId !== meeting.item.profileId ||
				item.state === "hidden" ||
				item.sourceKey.startsWith("retired:")
			)
				return [];
			const people = [...identities(record)].filter((who) => invitePeople.has(who)).length;
			const words = subjectWords(item.title);
			const overlap = [...words].filter((word) => subject.has(word)).length;
			const exactSubject = overlap > 0 && words.size === subject.size && words.size === overlap;
			if (!people && !exactSubject && overlap < 2) return [];
			return [{ item, score: (exactSubject ? 6 : Math.min(overlap, 5)) + Math.min(people, 3) * 2 }];
		})
		.sort(
			(a, b) =>
				b.score - a.score || b.item.sourceUpdatedAt - a.item.sourceUpdatedAt || a.item.id.localeCompare(b.item.id),
		)
		.slice(0, 8)
		.map(({ item }) => ({
			id: item.id,
			title: item.title.slice(0, 300),
			source: item.source,
			excerpt: (item.body || item.messages.at(-1)?.text || item.reason).slice(0, 800),
		}));
}

export function usesSuppliedMeetingItems(
	ids: readonly string[],
	items: readonly WorkMeetingRelatedItem[] = [],
): boolean {
	return new Set(ids).size === ids.length && ids.every((id) => items.some((item) => item.id === id));
}
