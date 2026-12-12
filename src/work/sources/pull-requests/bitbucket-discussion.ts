import { z } from "zod";
import { type Comment, invalid, type Read } from "./model.js";

export const bitbucketAccount = z
	.object({
		name: z.string().optional(),
		slug: z.string().optional(),
		displayName: z.string().nullish(),
		type: z.string().optional(),
	})
	.refine((user) => !!(user.name || user.slug));

export function login(user: z.infer<typeof bitbucketAccount>): string {
	return user.name || user.slug || "";
}

const id = z.number().int().positive();
const date = z.number().finite().nonnegative();
const activitySchema = z.object({
	id: id.optional(),
	createdDate: date.optional(),
	action: z.string(),
	commentAction: z.string().optional(),
	comment: z.unknown().optional(),
	commentId: id.optional(),
	commentParentId: z.number().int().nonnegative().nullish(),
});
const commentSchema = z.object({
	id,
	version: z.number().int().nonnegative().optional(),
	author: bitbucketAccount.optional(),
	text: z.string().optional(),
	state: z.string().optional(),
	createdDate: date.optional(),
	updatedDate: date.optional(),
	comments: z.array(z.unknown()).nullish(),
});

type Rank = readonly number[];
function atLeast(left: Rank, right: Rank): boolean {
	for (const [i, value] of left.entries()) {
		const other = right[i] ?? 0;
		if (value !== other) return value > other;
	}
	return true;
}

type Fields = Omit<z.infer<typeof commentSchema>, "id" | "version" | "comments">;
interface Node {
	fields: Partial<Fields>;
	rank: Rank;
	parent: number | null;
	lifecycle?: { resolved: boolean; rank: Rank };
	deleted: boolean;
}

export function bitbucketDiscussion(activities: readonly unknown[]): Read<{ comments: Comment[]; latest: number }> {
	const nodes = new Map<number, Node>();
	const activityIds = new Set<number>();
	let latest = 0;
	for (const rawActivity of activities) {
		const parsed = activitySchema.safeParse(rawActivity);
		if (!parsed.success) return invalid("Bitbucket returned an invalid activity entry.");
		const activity = parsed.data;
		const date = activity.createdDate ?? 0;
		const activityId = activity.id ?? 0;
		if (activityId && activityIds.has(activityId)) return invalid("Bitbucket returned repeated activity entries.");
		activityIds.add(activityId);
		latest = Math.max(latest, date);
		if (activity.action !== "COMMENTED") continue;
		const raw = activity.comment ?? (activity.commentAction === "DELETED" ? { id: activity.commentId } : undefined);
		const pending: { raw: unknown; parent: number | null; direct: boolean }[] = [
			{ raw, parent: activity.commentParentId || null, direct: true },
		];
		while (pending.length > 0) {
			const entry = pending.pop();
			if (!entry) break;
			const comment = commentSchema.safeParse(entry.raw);
			if (!comment.success) return invalid("Bitbucket returned an invalid comment.");
			const { id, version, comments, ...fields } = comment.data;
			const rank = [version ?? -1, date, activityId, Number(entry.direct)];
			const previous = nodes.get(id);
			if (previous?.parent && entry.parent && previous.parent !== entry.parent) {
				return invalid("Bitbucket returned conflicting comment parents.");
			}
			const node = previous ?? { fields: {}, rank, parent: null, deleted: false };
			if (atLeast(rank, node.rank)) {
				node.fields = { ...node.fields, ...fields };
				node.rank = rank;
			} else node.fields = { ...fields, ...node.fields };
			node.parent ??= entry.parent;
			if (entry.direct) {
				const action = activity.commentAction;
				if (action === "DELETED") node.deleted = true;
				const eventRank = [date, activityId];
				if (
					(action === "RESOLVED" || action === "REOPENED") &&
					(!node.lifecycle || atLeast(eventRank, node.lifecycle.rank))
				) {
					node.lifecycle = { resolved: action === "RESOLVED", rank: eventRank };
				}
			}
			nodes.set(id, node);
			for (const child of comments ?? []) pending.push({ raw: child, parent: id, direct: false });
		}
	}

	const comments: Comment[] = [];
	// Deleted nodes can lack content (including author); descendant visibility is resolved by the tree walker.
	for (const [id, node] of nodes) {
		const { author, text, state, createdDate, updatedDate } = node.fields;
		if (!node.deleted && (!author || text === undefined || createdDate === undefined))
			return invalid("Bitbucket comment content could not be verified.");
		comments.push({
			id: String(id),
			parentId: node.parent === null ? null : String(node.parent),
			author: author ? login(author) : "",
			displayName: author?.displayName ?? null,
			bot: author?.type === "BOT",
			text: text ?? "",
			at: createdDate ?? 0,
			updatedAt: updatedDate ?? createdDate ?? 0,
			resolved: node.lifecycle?.resolved ?? state === "RESOLVED",
			deleted: node.deleted,
		});
	}
	return { ok: true, value: { comments, latest } };
}
