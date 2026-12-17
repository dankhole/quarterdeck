import { createHash } from "node:crypto";
import { RUNTIME_JIRA_ISSUE_KEY_PATTERN } from "../../../core/api/integrations.js";
import type { WorkGitHostConnection, WorkPullRequestQueue, WorkTrackedRepository } from "../../../core/api/work.js";
import { safeIntegrationNavigationUrl } from "../../../integrations/link-parsing.js";
import type { WorkSourceObservation } from "../../types.js";
import { analyzeDiscussion } from "./discussion.js";
import type { HostReader } from "./http.js";
import { blocker, type PullRequestEvidence, sameLogin } from "./model.js";

export function repositoryKey(repository: WorkTrackedRepository): string {
	return `pr:${repository.hostId}:${repository.namespace}/${repository.repo}`;
}

function groupKeys(own: string, title: string, branch: string): string[] {
	const keys = new Set([own]);
	for (const match of `${title}\n${branch}`.matchAll(/\b[A-Z][A-Z0-9_]*-[1-9][0-9]*\b/g)) {
		const key = match[0];
		if (key.length <= 64 && RUNTIME_JIRA_ISSUE_KEY_PATTERN.test(key)) keys.add(`jira:${key}`);
	}
	return [...keys].slice(0, 20);
}

export function pullRequestWebUrl(
	webBase: string,
	provider: WorkGitHostConnection["provider"],
	repository: WorkTrackedRepository,
	number: number,
): string | null {
	const ns = encodeURIComponent(repository.namespace);
	const repo = encodeURIComponent(repository.repo);
	const project = ns.startsWith("~") ? `users/${ns.slice(1)}` : `projects/${ns}`;
	const path =
		provider === "github" ? `${ns}/${repo}/pull/${number}` : `${project}/repos/${repo}/pull-requests/${number}`;
	return safeIntegrationNavigationUrl(`${webBase.replace(/\/+$/, "")}/${path}`);
}

export function buildObservation(
	host: HostReader,
	tracked: WorkTrackedRepository,
	evidence: PullRequestEvidence,
	options: { sourceKey?: string; excludedDraft?: boolean } = {},
): WorkSourceObservation {
	const { pr } = evidence;
	const changeNote = pr.state === "merged" ? "Merged" : pr.state === "declined" ? "Declined" : null;
	const { username } = host.connection;
	const mine = sameLogin(pr.author, username);
	const ownReviewStatus =
		evidence.reviewers.find((reviewer) => sameLogin(reviewer.username, username))?.status ?? null;
	const { reviewPolicy } = evidence;
	const exclusionReason = changeNote ? undefined : reviewPolicy?.exclusionReason?.slice(0, 1000);
	const reviewRequested =
		!changeNote &&
		!exclusionReason &&
		(reviewPolicy
			? !!reviewPolicy.reviewReason
			: !pr.draft && !mine && ownReviewStatus !== null && ownReviewStatus !== "approved");
	const discussion = evidence.discussion ?? analyzeDiscussion(evidence.comments, username);
	if (!discussion.ok && !evidence.discussion) {
		evidence.verification ??= "Could not verify discussion threads.";
		evidence.failures.push(discussion.failure);
	}
	const { awaitingYou, awaitingOthers, actionableReplies, visible } = discussion.ok
		? {
				...discussion.value,
				awaitingYou: exclusionReason ? 0 : discussion.value.awaitingYou,
				awaitingOthers: exclusionReason ? 0 : discussion.value.awaitingOthers,
			}
		: { awaitingYou: 0, awaitingOthers: 0, actionableReplies: [], visible: [] };
	const quiet = options.excludedDraft || changeNote || exclusionReason;
	const verification = quiet ? null : (evidence.verification?.slice(0, 1000) ?? null);
	const blockers =
		quiet && !(exclusionReason && mine)
			? []
			: [...new Map(evidence.blockers.map((entry) => [`${entry.kind}:${entry.summary}`, entry])).values()];
	if (awaitingYou && !quiet)
		blockers.push(
			blocker(
				"unanswered_comments",
				`${awaitingYou} ${awaitingYou === 1 ? "thread needs" : "threads need"} your reply`,
			),
		);
	if (awaitingOthers && !quiet)
		blockers.push(
			blocker(
				"unanswered_comments",
				`${awaitingOthers} ${awaitingOthers === 1 ? "thread is" : "threads are"} waiting for a reply from someone else`,
			),
		);
	if (pr.draft && !changeNote) blockers.push(blocker("draft", "Draft pull request"));

	const queues: WorkPullRequestQueue[] = [];
	if (changeNote) queues.push("recently_closed");
	else if (!options.excludedDraft) {
		if (mine) queues.push("mine");
		if (exclusionReason) queues.push("excluded");
		if (verification) queues.push("needs_verification");
		if (awaitingOthers && !awaitingYou && !(reviewPolicy && verification)) queues.push("waiting_for_replies");
		if (reviewRequested && !verification && (!awaitingOthers || awaitingYou)) queues.push("needs_my_review");
	}
	if (!queues.length) queues.push("tracked");

	let kind: WorkSourceObservation["kind"];
	let suggestedState: WorkSourceObservation["suggestedState"];
	let reason: string;
	const activeBlocker = blockers.find((entry) => entry.kind !== "unanswered_comments" && entry.kind !== "draft");
	if (changeNote || options.excludedDraft) {
		kind = "pr_tracked";
		suggestedState = "watching";
		reason = changeNote ?? "Converted to draft";
	} else if (exclusionReason) {
		const blocked = mine && activeBlocker && !pr.draft;
		kind = mine ? "pr_mine" : "pr_tracked";
		suggestedState = blocked ? "needs_you" : "watching";
		reason = blocked ? `Your pull request is blocked: ${activeBlocker.summary}` : exclusionReason;
	} else if (reviewPolicy && verification) {
		kind = "pr_needs_verification";
		suggestedState = "for_review";
		reason = verification;
	} else if (awaitingYou) {
		kind = "pr_reply_needed";
		suggestedState = "needs_you";
		reason = "A reply in a discussion you joined is waiting for you.";
	} else if (verification) {
		kind = "pr_needs_verification";
		suggestedState = "for_review";
		reason = verification;
	} else if (mine && activeBlocker && !pr.draft) {
		kind = "pr_mine";
		suggestedState = "needs_you";
		reason = `Your pull request is blocked: ${activeBlocker.summary}`;
	} else if (awaitingOthers) {
		kind = "pr_waiting_for_replies";
		suggestedState = "waiting";
		reason = "Your discussion is waiting for a reply from someone else.";
	} else if (reviewRequested) {
		kind = "pr_review_requested";
		suggestedState = "needs_you";
		reason = reviewPolicy?.reviewReason ?? "You're a reviewer and haven't approved the current commit.";
	} else {
		kind = mine ? "pr_mine" : "pr_tracked";
		suggestedState = reviewPolicy || mine || pr.draft ? "watching" : "for_review";
		reason = mine ? "You opened this pull request." : "Open pull request in a repository you track.";
	}

	const sourceKey = options.sourceKey ?? `${repositoryKey(tracked)}#${pr.number}`;
	const recent = [...visible].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)).slice(-200);
	const attentionVersion = createHash("sha256")
		.update(
			JSON.stringify({
				head: pr.head,
				reviewRequested,
				directReviewRequest: !pr.draft && !changeNote && !exclusionReason && evidence.directReviewRequest,
				ownReviewStatus: exclusionReason ? null : ownReviewStatus,
				replies:
					quiet || (reviewPolicy && verification)
						? []
						: [...actionableReplies]
								.sort((a, b) => a.id.localeCompare(b.id))
								.map((reply) => [reply.id, reply.text]),
				blockers: blockers.map((entry) => `${entry.kind}:${entry.summary}`).sort(),
				...(reviewPolicy && { decision: { kind, suggestedState, queues, exclusionReason, verification, reason } }),
			}),
		)
		.digest("hex");
	return {
		source: "pull_request",
		sourceKey,
		kind,
		suggestedState,
		reason,
		title: pr.title.slice(0, 1000),
		body: pr.body?.slice(0, 100_000) ?? null,
		url: pullRequestWebUrl(host.bases.web, host.connection.provider, tracked, pr.number),
		sourceVersion: `${pr.head}:${evidence.latestActivity}`,
		attentionVersion,
		sourceUpdatedAt: evidence.latestActivity,
		groupKeys: groupKeys(sourceKey, pr.title, pr.sourceBranch),
		ownGroupKey: sourceKey,
		changeNote,
		sourceClosed: changeNote !== null,
		messages: recent.map((comment) => ({
			id: comment.id.slice(0, 128),
			author: (comment.displayName || comment.author).slice(0, 255),
			authorId: comment.author.slice(0, 128),
			fromMe: sameLogin(comment.author, username),
			at: comment.at,
			text: comment.text.slice(0, 40_000),
		})),
		facet: {
			source: "pull_request",
			provider: host.connection.provider,
			hostId: tracked.hostId,
			namespace: tracked.namespace,
			repo: tracked.repo,
			number: pr.number,
			author: pr.author.slice(0, 255),
			authorDisplayName: pr.authorDisplayName?.slice(0, 255) ?? null,
			sourceBranch: pr.sourceBranch.slice(0, 255),
			targetBranch: pr.targetBranch.slice(0, 255),
			headCommit: pr.head,
			draft: pr.draft,
			state: pr.state,
			queues,
			reviewers: evidence.reviewers.map((person) => ({
				...person,
				username: person.username.slice(0, 255),
				displayName: person.displayName?.slice(0, 255) ?? null,
			})),
			blockers,
			changedLines: pr.changedLines,
			threadsAwaitingYou: awaitingYou,
			threadsAwaitingOthers: awaitingOthers,
			verificationNote: verification,
			...(exclusionReason && { exclusionReason }),
			...(evidence.discussion?.ok && {
				commentedByMe: visible.some((comment) => sameLogin(comment.author, username)),
			}),
		},
		ruleSubjects: {
			repository: `${tracked.namespace}/${tracked.repo}`,
			author: pr.author,
			channels: [],
			people: [
				...new Set([
					pr.author,
					...evidence.reviewers.map((person) => person.username),
					...recent.map((comment) => comment.author),
				]),
			],
			bots: [...new Set(recent.filter((comment) => comment.bot).map((comment) => comment.author))],
		},
	};
}
