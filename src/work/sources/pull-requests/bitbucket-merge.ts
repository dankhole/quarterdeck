import { z } from "zod";
import { bitbucketAccount, login } from "./bitbucket-discussion.js";
import { type Blocker, blocker, invalid, type Read, sameLogin } from "./model.js";

const mergeSchema = z.object({
	conflicted: z.boolean().optional(),
	vetoes: z.array(z.object({ summaryMessage: z.string().default(""), detailedMessage: z.string().default("") })),
});
const strictMergeSchema = mergeSchema.extend({ conflicted: z.boolean(), canMerge: z.boolean().optional() });
const namedApproval = /^@?([\w.-]+) must review and approve this pull request before it can be merged\.?$/i;
const generalApproval =
	/^(?:you still need|requires?) \d+ (?:more )?approvals?(?: before this pull request can be merged)?\.?$/i;
const taskRequirement =
	/\b(?:unresolved tasks?|requires? all tasks? to be resolved|all tasks? must be (?:complete|resolved)|open tasks?)\b/i;

export type ApprovalRequirement =
	| { kind: "needed"; codeOwners?: true }
	| { kind: "satisfied" }
	| { kind: "unverified"; reason: string };

export function bitbucketMerge(
	raw: unknown,
	username: string,
	{ reviewRequested, strict }: { reviewRequested: boolean; strict: boolean },
): Read<{
	blockers: Blocker[];
	taskVeto: boolean;
	verification: string | null;
	approval: ApprovalRequirement;
	fallback: boolean;
}> {
	const parsed = (strict ? strictMergeSchema : mergeSchema).safeParse(raw);
	if (!parsed.success) return invalid("Bitbucket returned invalid merge requirements.");
	const { conflicted, vetoes } = parsed.data;
	if (
		strict &&
		((!conflicted && !vetoes.length && "canMerge" in parsed.data && parsed.data.canMerge === false) ||
			vetoes.some((veto) => !(veto.summaryMessage + veto.detailedMessage).trim()))
	)
		return invalid("Bitbucket returned incomplete merge requirements.");
	const blockers: Blocker[] = [];
	if (conflicted) blockers.push(blocker("conflicts", "Merge conflicts"));
	let taskVeto = false;
	let unrestricted = false;
	let uncertain = false;
	const named = new Set<string>();
	let approvalVeto = false;
	let unknownVeto = false;
	for (const { summaryMessage, detailedMessage } of vetoes) {
		const description = `${summaryMessage} ${detailedMessage}`;
		const task = taskRequirement.test(description);
		if (task) taskVeto = true;
		if (task && !strict) continue;
		const changesRequested = /\b(?:changes requested|needs work)\b/i.test(description);
		if (changesRequested) blockers.push(blocker("changes_requested", "Changes requested"));
		if (changesRequested && !strict) continue;
		if (/approv|reviewer|code[ -]owners?/i.test(description)) {
			approvalVeto = true;
			blockers.push(
				blocker("missing_approvals", detailedMessage || summaryMessage || "Required approvals are missing"),
			);
			const requiredReviewer = namedApproval.exec(detailedMessage.trim())?.[1];
			if (requiredReviewer) named.add(requiredReviewer);
			else if (
				summaryMessage.trim().toLowerCase() === "requires approvals" &&
				generalApproval.test(detailedMessage.trim()) &&
				(!strict || /\b[1-9]\d*\b/.test(detailedMessage))
			)
				unrestricted = true;
			else uncertain = true;
		} else if (!task && !changesRequested && !/\b(?:builds?|checks?|tests?|conflicts?|draft)\b/i.test(description)) {
			// Build vetoes are not proof about the scanned head; use pinned checks instead.
			unknownVeto = true;
			blockers.push(
				blocker("other", summaryMessage || detailedMessage || "Bitbucket reports another merge requirement"),
			);
		}
	}
	const mayApprove = unrestricted || [...named].some((name) => sameLogin(name, username));
	let verification: string | null = null;
	if (!mayApprove) {
		if (uncertain)
			verification =
				"Cannot verify whether your approval satisfies the remaining reviewer or code owner requirement.";
		else if (named.size) {
			const names = [...named];
			verification = `Remaining approval is required from ${(strict ? names.sort() : names).join(", ")}.`;
		} else if (conflicted && !approvalVeto) {
			// No approval vetoes during a conflict are not proof. Opting to see satisfied PRs does not change that.
			verification =
				"Bitbucket reported a conflict without approval requirements; cannot verify who still needs to approve.";
		}
	}
	const uncertainty = verification ?? (unknownVeto ? "Bitbucket reported an unrecognized merge requirement." : null);
	const approval: ApprovalRequirement = mayApprove
		? { kind: "needed" }
		: uncertainty
			? { kind: "unverified", reason: uncertainty }
			: { kind: "satisfied" };
	return {
		ok: true,
		value: {
			blockers,
			taskVeto,
			verification: reviewRequested ? verification : null,
			approval,
			fallback: conflicted === true && vetoes.length === 0,
		},
	};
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
