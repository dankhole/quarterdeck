import { type Comment, type Discussion, invalid, type Read, sameLogin } from "./model.js";

const ACKNOWLEDGMENT = /^(?:(?:thanks|thank you|lgtm|resolved)[.!\s]*$|not in this pr\b)/i;

export function analyzeDiscussion(
	comments: readonly Comment[],
	username: string,
	{ includeIncomingAcknowledgments = false } = {},
): Read<Discussion> {
	const nodes = new Map(comments.map((comment) => [comment.id, comment]));
	if (nodes.size !== comments.length) return invalid("Discussion returned repeated comments.");
	const children = new Map<string, Comment[]>();
	const roots: Comment[] = [];
	for (const comment of comments) {
		if (!comment.parentId) {
			roots.push(comment);
			continue;
		}
		if (!nodes.has(comment.parentId)) return invalid("Discussion returned a reply without its parent.");
		const siblings = children.get(comment.parentId) ?? [];
		siblings.push(comment);
		children.set(comment.parentId, siblings);
	}
	let awaitingYou = 0;
	let awaitingOthers = 0;
	let visited = 0;
	const visible: Comment[] = [];
	const actionableReplies: Comment[] = [];
	for (const root of roots) {
		// Store ancestry before visiting children; reduce descendants in reverse order.
		const branch = [{ comment: root, mineAbove: false, closed: false, deleted: false }];
		for (let i = 0; i < branch.length; i++) {
			const entry = branch[i];
			if (!entry) continue;
			const { comment } = entry;
			entry.closed ||= comment.resolved;
			entry.deleted ||= comment.deleted;
			if (!entry.deleted) visible.push(comment);
			const mineAbove = entry.mineAbove || sameLogin(comment.author, username);
			for (const child of children.get(comment.id) ?? []) {
				branch.push({ comment: child, mineAbove, closed: entry.closed, deleted: entry.deleted });
			}
		}
		visited += branch.length;
		let needsYou = false;
		let needsOthers = false;
		const descendants = new Map<string, { mine: boolean; other: boolean }>();
		for (const entry of branch.reverse()) {
			const { comment, mineAbove } = entry;
			if (entry.closed || entry.deleted || comment.threaded === false) continue;
			const mine = sameLogin(comment.author, username);
			const below = descendants.get(comment.id);
			const acknowledgment = ACKNOWLEDGMENT.test(comment.text.trim());
			if (mine && !below?.other && !acknowledgment) needsOthers = true;
			if (!mine && mineAbove && !below?.mine && (!acknowledgment || includeIncomingAcknowledgments)) {
				needsYou = true;
				actionableReplies.push(comment);
			}
			if (comment.parentId) {
				const parent = descendants.get(comment.parentId) ?? { mine: false, other: false };
				parent.mine ||= mine || !!below?.mine;
				parent.other ||= !mine || !!below?.other;
				descendants.set(comment.parentId, parent);
			}
		}
		if (needsYou) awaitingYou++;
		if (needsOthers) awaitingOthers++;
	}
	if (visited !== nodes.size) return invalid("Discussion returned a cyclic comment thread.");
	return { ok: true, value: { awaitingYou, awaitingOthers, actionableReplies, visible } };
}
