import { z } from "zod";
import { bitbucketAccount, login } from "./bitbucket-discussion.js";
import { type Blocker, blocker, invalid, type Read, sameLogin } from "./model.js";

const mergeSchema = z.object({
	conflicted: z.boolean().default(false),
	vetoes: z.array(z.object({ summaryMessage: z.string().default(""), detailedMessage: z.string().default("") })),
});
const namedApproval = /^@?([\w.-]+) must review and approve this pull request before it can be merged\.?$/i;
const generalApproval =
	/^(?:you still need|requires?) \d+ (?:more )?approvals?(?: before this pull request can be merged)?\.?$/i;
const taskRequirement =
	/\b(?:unresolved tasks?|requires? all tasks? to be resolved|all tasks? must be (?:complete|resolved)|open tasks?)\b/i;

export function bitbucketMerge(
	raw: unknown,
	username: string,
	reviewRequested: boolean,
): Read<{
	blockers: Blocker[];
	taskVeto: boolean;
	verification: string | null;
}> {
	const parsed = mergeSchema.safeParse(raw);
	if (!parsed.success) return invalid("Bitbucket returned invalid merge requirements.");
	const { conflicted, vetoes } = parsed.data;
	const blockers: Blocker[] = [];
	if (conflicted) blockers.push(blocker("conflicts", "Merge conflicts"));
	let taskVeto = false;
	let unrestricted = false;
	let uncertain = false;
	const named = new Set<string>();
	let approvalVeto = false;
	for (const { summaryMessage, detailedMessage } of vetoes) {
		const description = `${summaryMessage} ${detailedMessage}`;
		if (taskRequirement.test(description)) taskVeto = true;
		else if (/\b(?:changes requested|needs work)\b/i.test(description)) {
			blockers.push(blocker("changes_requested", "Changes requested"));
		} else if (/approv|reviewer|code[ -]owners?/i.test(description)) {
			approvalVeto = true;
			blockers.push(
				blocker("missing_approvals", detailedMessage || summaryMessage || "Required approvals are missing"),
			);
			const requiredReviewer = namedApproval.exec(detailedMessage.trim())?.[1];
			if (requiredReviewer) named.add(requiredReviewer);
			else if (
				summaryMessage.trim().toLowerCase() === "requires approvals" &&
				generalApproval.test(detailedMessage.trim())
			)
				unrestricted = true;
			else uncertain = true;
		} else if (!/\b(?:builds?|checks?|tests?|conflicts?|draft)\b/i.test(description)) {
			// Build vetoes are not proof about the scanned head; use pinned checks instead.
			blockers.push(
				blocker("other", summaryMessage || detailedMessage || "Bitbucket reports another merge requirement"),
			);
		}
	}
	let verification: string | null = null;
	if (reviewRequested && !unrestricted && ![...named].some((name) => sameLogin(name, username))) {
		if (uncertain)
			verification =
				"Cannot verify whether your approval satisfies the remaining reviewer or code owner requirement.";
		else if (named.size) verification = `Remaining approval is required from ${[...named].join(", ")}.`;
		else if (conflicted && !approvalVeto)
			verification =
				"Bitbucket reported a conflict without approval requirements; cannot verify who still needs to approve.";
	}
	return { ok: true, value: { blockers, taskVeto, verification } };
}

const taskSchema = z.object({
	id: z.number().int().positive(),
	state: z.enum(["OPEN", "RESOLVED"]),
	createdBy: bitbucketAccount.nullish(),
	author: bitbucketAccount.nullish(),
});

export function countBitbucketTasks(
	raw: readonly unknown[],
	username: string,
	veto: boolean,
): Read<{ total: number; own: number }> {
	const ids = new Set<number>();
	let total = 0;
	let own = 0;
	for (const value of raw) {
		const task = taskSchema.safeParse(value);
		if (!task.success || ids.has(task.data.id))
			return invalid("Bitbucket returned invalid or repeated blocker comments.");
		ids.add(task.data.id);
		if (task.data.state !== "OPEN") continue;
		const creator = task.data.createdBy ?? task.data.author;
		if (!creator) return invalid("Bitbucket did not identify an open task's creator.");
		total++;
		if (sameLogin(login(creator), username)) own++;
	}
	if (veto && !total) return invalid("Bitbucket reports unresolved tasks but returned no open blocker comments.");
	return { ok: true, value: { total, own } };
}
