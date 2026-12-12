import { z } from "zod";
import type { WorkTrackedRepository } from "../../../core/api/work.js";
import { bitbucketAccount, bitbucketDiscussion, login } from "./bitbucket-discussion.js";
import { bitbucketMerge, countBitbucketTasks } from "./bitbucket-merge.js";
import { type HostReader, header } from "./http.js";
import {
	blocker,
	invalid,
	latestDate,
	type PullRequest,
	type PullRequestEvidence,
	pullRequestEvidence,
	type Read,
	type RepositoryReader,
	type Reviewer,
	sameLogin,
} from "./model.js";
import { bitbucketPages } from "./pagination.js";

const state = z.enum(["OPEN", "MERGED", "DECLINED"]);
const minimal = z.object({ id: z.number().int().positive(), state });
const ref = z.object({ id: z.string().optional(), displayId: z.string().optional() });
const reviewer = z.object({
	user: bitbucketAccount,
	status: z.enum(["APPROVED", "NEEDS_WORK", "UNAPPROVED"]).optional(),
	approved: z.boolean().optional(),
	lastReviewedCommit: z.string().nullish(),
});
const pull = minimal.extend({
	title: z.string(),
	description: z.string().nullish(),
	draft: z.boolean().optional(),
	isDraft: z.boolean().optional(),
	updatedDate: z.number().finite().nonnegative(),
	fromRef: ref.extend({ latestCommit: z.string().regex(/^[a-f\d]{1,64}$/i) }),
	toRef: ref,
	author: z.object({ user: bitbucketAccount }),
	reviewers: z.array(reviewer),
});
const build = z.object({
	key: z.string().min(1),
	state: z.enum(["SUCCESSFUL", "FAILED", "CANCELLED", "INPROGRESS", "UNKNOWN"]),
	commit: z.string().optional(),
	dateAdded: z.number().finite().nonnegative().optional(),
});

const branch = (value: z.infer<typeof ref>): string => value.displayId ?? value.id?.replace(/^refs\/heads\//, "") ?? "";
const pullState = (value: z.infer<typeof state>): PullRequest["state"] =>
	value === "OPEN" ? "open" : value === "MERGED" ? "merged" : "declined";

function parsePull(value: z.infer<typeof pull>): PullRequest {
	return {
		number: value.id,
		state: pullState(value.state),
		title: value.title,
		body: value.description ?? null,
		draft: value.draft ?? value.isDraft ?? false,
		updatedAt: value.updatedDate,
		head: value.fromRef.latestCommit,
		author: login(value.author.user),
		authorDisplayName: value.author.user.displayName ?? null,
		sourceBranch: branch(value.fromRef),
		targetBranch: branch(value.toRef),
		// The standard changes API describes file operations, not line counts.
		changedLines: null,
	};
}

function reviewerStatus(raw: z.infer<typeof reviewer>, head: string): Reviewer["status"] {
	const status = raw.status ?? (raw.approved ? "APPROVED" : "UNAPPROVED");
	if (status === "NEEDS_WORK") return "needs_work";
	if (status === "APPROVED" && (!raw.lastReviewedCommit || raw.lastReviewedCommit === head)) return "approved";
	return "unapproved";
}

function reviewersAtHead(reviewers: z.infer<typeof reviewer>[], head: string): Reviewer[] {
	return reviewers.map((raw) => ({
		username: login(raw.user),
		displayName: raw.user.displayName ?? null,
		status: reviewerStatus(raw, head),
	}));
}

async function readChecks(host: HostReader, repo: string, head: string, evidence: PullRequestEvidence): Promise<void> {
	const commit = encodeURIComponent(head);
	const result = await bitbucketPages(
		host,
		`/rest/api/latest/${repo}/commits/${commit}/builds`,
		{},
		{ legacyPath: `/rest/build-status/1.0/commits/${commit}` },
	);
	if (result.failure) evidence.failures.push(result.failure);
	let failed = 0;
	let pending = 0;
	const keys = new Set<string>();
	for (const raw of result.values) {
		const parsed = build.safeParse(raw);
		if (
			!parsed.success ||
			(parsed.data.commit !== undefined && parsed.data.commit !== head) ||
			keys.has(parsed.data.key)
		) {
			evidence.failures.push(invalid("Bitbucket returned inconsistent build checks for this commit.").failure);
			continue;
		}
		const check = parsed.data;
		keys.add(check.key);
		if (check.state === "FAILED" || check.state === "CANCELLED") failed++;
		if (check.state === "INPROGRESS") pending++;
		if (check.state === "UNKNOWN") evidence.failures.push(invalid("A Bitbucket build status is unknown.").failure);
		evidence.latestActivity = Math.max(evidence.latestActivity, check.dateAdded ?? 0);
	}
	if (failed)
		evidence.blockers.push(
			blocker("failed_checks", `${failed} failed ${failed === 1 ? "check" : "checks"} on this commit`),
		);
	if (pending)
		evidence.blockers.push(
			blocker("pending_checks", `${pending} pending ${pending === 1 ? "check" : "checks"} on this commit`),
		);
}

export function bitbucketRepository(host: HostReader, tracked: WorkTrackedRepository): RepositoryReader {
	const repo = `projects/${encodeURIComponent(tracked.namespace)}/repos/${encodeURIComponent(tracked.repo)}`;
	const pulls = `/rest/api/1.0/${repo}/pull-requests`;
	const reviewersByNumber = new Map<number, z.infer<typeof reviewer>[]>();
	return {
		list: () => bitbucketPages(host, pulls, { state: "OPEN" }, { repositoryList: true }),
		parseOpen(raw) {
			const result = pull.safeParse(raw);
			if (!result.success || result.data.state !== "OPEN") return null;
			if (!reviewersByNumber.has(result.data.id)) reviewersByNumber.set(result.data.id, result.data.reviewers);
			return parsePull(result.data);
		},
		async state(number) {
			const response = await host.request(`${pulls}/${number}`);
			if (!response.ok) return response;
			const known = minimal.safeParse(response.value.body);
			if (!known.success || known.data.id !== number)
				return invalid("Bitbucket could not verify the pull request state.");
			const state = pullState(known.data.state);
			const detail = pull.safeParse(response.value.body);
			const evidence = detail.success
				? pullRequestEvidence(
						parsePull(detail.data),
						reviewersAtHead(detail.data.reviewers, detail.data.fromRef.latestCommit),
					)
				: null;
			return { ok: true, value: { state, evidence } };
		},
		async read(pr) {
			const path = `${pulls}/${pr.number}`;
			const username = host.connection.username;
			const rawReviewers = reviewersByNumber.get(pr.number) ?? [];
			const reviewers = reviewersAtHead(rawReviewers, pr.head);
			const evidence = pullRequestEvidence(pr, reviewers);
			const { failures } = evidence;
			const me = rawReviewers.find((raw) => sameLogin(login(raw.user), username));
			evidence.directReviewRequest = !!me;
			const eligibleForReview = !pr.draft && !sameLogin(pr.author, username);
			if (eligibleForReview && me && reviewerStatus(me, pr.head) === "approved" && !me.lastReviewedCommit) {
				evidence.verification = "Bitbucket did not identify which commit your approval reviewed.";
			}
			const mergeResponse = await host.request(`${path}/merge`);
			const merge = mergeResponse.ok
				? bitbucketMerge(
						mergeResponse.value.body,
						username,
						eligibleForReview && !!me && reviewerStatus(me, pr.head) !== "approved",
					)
				: mergeResponse;
			if (merge.ok) {
				evidence.blockers.push(...merge.value.blockers);
				evidence.verification ??= merge.value.verification;
			} else {
				failures.push(merge.failure);
				evidence.verification ??= "Could not verify Bitbucket merge requirements.";
			}
			if (
				reviewers.some((person) => person.status === "needs_work") &&
				!evidence.blockers.some((block) => block.kind === "changes_requested")
			)
				evidence.blockers.push(blocker("changes_requested", "A reviewer requested changes"));

			const activities = await bitbucketPages(host, `${path}/activities`);
			const discussion = activities.failure
				? ({ ok: false, failure: activities.failure } as const)
				: bitbucketDiscussion(activities.values);
			if (discussion.ok) {
				evidence.comments = discussion.value.comments;
				evidence.latestActivity = latestDate(
					discussion.value.comments.map((comment) => comment.updatedAt),
					Math.max(evidence.latestActivity, discussion.value.latest),
				);
			} else {
				failures.push(discussion.failure);
				evidence.verification ??= "Could not verify Bitbucket discussion threads.";
			}

			const tasks = await bitbucketPages(host, `${path}/blocker-comments`);
			const counts = tasks.failure
				? ({ ok: false, failure: tasks.failure } as const)
				: countBitbucketTasks(tasks.values, username, merge.ok && merge.value.taskVeto);
			if (!counts.ok) {
				failures.push(counts.failure);
				evidence.verification ??= `Could not verify current open tasks. ${counts.failure.message}`;
			} else if (counts.value.total) {
				const { total, own } = counts.value;
				evidence.blockers.push(
					blocker(
						"open_tasks",
						`${total} open ${total === 1 ? "task" : "tasks"}${own ? ` (${own} you created)` : ""}`,
					),
				);
			}
			await readChecks(host, repo, pr.head, evidence);
			return evidence;
		},
	};
}

export async function bitbucketIdentity(host: HostReader): Promise<Read<string | null>> {
	const response = await host.request("/rest/api/1.0/projects?limit=1");
	if (!response.ok) return response;
	if (!z.object({ values: z.array(z.unknown()), isLastPage: z.boolean() }).safeParse(response.value.body).success) {
		return invalid("Bitbucket returned an invalid connection response.");
	}
	const username = header(response.value.headers, "x-ausername")?.trim();
	if (username?.toLowerCase() === "anonymous") {
		return {
			ok: false,
			failure: { kind: "auth_required", message: "Bitbucket treated this credential as anonymous." },
		};
	}
	return { ok: true, value: username || null };
}
