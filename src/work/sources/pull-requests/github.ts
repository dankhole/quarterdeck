import { z } from "zod";
import type { WorkTrackedRepository } from "../../../core/api/work.js";
import { githubChecks, githubDate, githubReviewMetadata, githubUser } from "./github-evidence.js";
import type { HostReader } from "./http.js";
import {
	blocker,
	type Comment,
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
import { githubPages } from "./pagination.js";

const id = z.number().int().positive();
const minimum = z.object({
	number: id,
	state: z.enum(["open", "closed"]),
	merged: z.boolean().optional(),
	merged_at: githubDate.nullish(),
	closed_at: githubDate.nullish(),
});
const ref = z.object({ ref: z.string() });
const pull = minimum.extend({
	title: z.string(),
	body: z.string().nullish(),
	draft: z.boolean().default(false),
	user: githubUser,
	head: ref.extend({ sha: z.string().regex(/^[a-f\d]{1,64}$/i) }),
	base: ref,
	updated_at: githubDate,
	mergeable: z.boolean().nullish(),
	mergeable_state: z.string().optional(),
	additions: z.number().int().nonnegative().optional(),
	deletions: z.number().int().nonnegative().optional(),
	requested_reviewers: z.array(githubUser).nullish(),
	requested_teams: z.array(z.unknown()).nullish(),
});
const review = z.object({
	id,
	user: githubUser.nullable(),
	submitted_at: githubDate.nullish(),
	commit_id: z.string().nullish(),
	state: z.enum(["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED", "PENDING"]),
});
const issueComment = z.object({
	id,
	user: githubUser,
	body: z.string(),
	created_at: githubDate,
	updated_at: githubDate,
});
const inlineComment = issueComment.extend({ node_id: z.string().min(1), in_reply_to_id: id.nullish() });

type RawPull = z.infer<typeof pull>;
type RawReview = z.infer<typeof review>;

function state(raw: z.infer<typeof minimum>): PullRequest["state"] {
	return raw.state === "open" ? "open" : raw.merged || raw.merged_at != null ? "merged" : "declined";
}

function parsePull(raw: RawPull): PullRequest {
	return {
		number: raw.number,
		state: state(raw),
		title: raw.title,
		body: raw.body ?? null,
		draft: raw.draft,
		author: raw.user.login,
		authorDisplayName: raw.user.name ?? null,
		head: raw.head.sha,
		sourceBranch: raw.head.ref,
		targetBranch: raw.base.ref,
		updatedAt: raw.updated_at,
		changedLines: raw.additions === undefined || raw.deletions === undefined ? null : raw.additions + raw.deletions,
	};
}

async function readReviewers(
	host: HostReader,
	path: string,
	rawPull: RawPull,
	evidence: PullRequestEvidence,
): Promise<void> {
	const requested = rawPull.requested_reviewers ?? [];
	evidence.directReviewRequest = requested.some((reviewer) => sameLogin(reviewer.login, host.connection.username));
	const reviewers = new Map<string, Reviewer>(
		requested.map((user) => [
			user.login.toLowerCase(),
			{ username: user.login, displayName: user.name ?? null, status: "unapproved" },
		]),
	);
	const result = await githubPages(host, `${path}/reviews`);
	if (result.failure) {
		evidence.failures.push(result.failure);
		evidence.verification ??= "Could not verify GitHub reviews.";
	}
	const ids = new Set<number>();
	const reviews: RawReview[] = [];
	for (const value of result.values) {
		const parsed = review.safeParse(value);
		if (!parsed.success || ids.has(parsed.data.id)) {
			evidence.failures.push(invalid("GitHub returned invalid or repeated reviews.").failure);
			evidence.verification ??= "Could not verify GitHub reviews.";
			continue;
		}
		ids.add(parsed.data.id);
		if (parsed.data.state === "PENDING") continue;
		evidence.latestActivity = Math.max(evidence.latestActivity, parsed.data.submitted_at ?? 0);
		if (parsed.data.state !== "COMMENTED") reviews.push(parsed.data);
	}
	for (const entry of reviews.sort((a, b) => (a.submitted_at ?? 0) - (b.submitted_at ?? 0) || a.id - b.id)) {
		if (!entry.user) continue;
		const who = entry.user.login.toLowerCase();
		const status =
			entry.state === "CHANGES_REQUESTED"
				? "needs_work"
				: entry.state === "APPROVED" && entry.commit_id === evidence.pr.head
					? "approved"
					: "unapproved";
		reviewers.set(who, { username: entry.user.login, displayName: entry.user.name ?? null, status });
	}
	evidence.reviewers = [...reviewers.values()];
	if (
		!evidence.pr.draft &&
		!sameLogin(evidence.pr.author, host.connection.username) &&
		rawPull.requested_teams?.length &&
		!reviewers.has(host.connection.username.toLowerCase())
	) {
		evidence.verification ??= "A team was requested for review; could not verify whether the request includes you.";
	}
}

function message(raw: z.infer<typeof issueComment>, id: string, parentId: string | null, resolved: boolean): Comment {
	return {
		id,
		parentId,
		author: raw.user.login,
		displayName: raw.user.name ?? null,
		bot: raw.user.type === "Bot",
		text: raw.body,
		at: raw.created_at,
		updatedAt: raw.updated_at,
		resolved,
		deleted: false,
	};
}

async function readComments(
	host: HostReader,
	repo: string,
	path: string,
	threadRoots: Map<string, boolean> | null,
	evidence: PullRequestEvidence,
): Promise<void> {
	const issue = await githubPages(host, `${repo}/issues/${evidence.pr.number}/comments`);
	const inline = await githubPages(host, `${path}/comments`);
	const messages: Comment[] = [];
	const roots = new Set<string>();
	const bad = (reason: string): void => {
		evidence.failures.push(invalid(reason).failure);
		evidence.verification ??= "Could not verify GitHub discussion threads.";
	};
	for (const raw of issue.values) {
		const parsed = issueComment.safeParse(raw);
		if (!parsed.success) bad("GitHub returned invalid conversation comments.");
		else messages.push({ ...message(parsed.data, `issue:${parsed.data.id}`, null, false), threaded: false });
	}
	let inlineVerified = !inline.failure && threadRoots !== null;
	for (const raw of inline.values) {
		const parsed = inlineComment.safeParse(raw);
		if (!parsed.success) {
			bad("GitHub returned invalid inline comments.");
			inlineVerified = false;
			continue;
		}
		const { id, in_reply_to_id, node_id } = parsed.data;
		if (!in_reply_to_id) roots.add(node_id);
		messages.push(
			message(
				parsed.data,
				String(id),
				in_reply_to_id ? String(in_reply_to_id) : null,
				threadRoots?.get(node_id) ?? false,
			),
		);
	}
	if (
		threadRoots &&
		!inline.failure &&
		(threadRoots.size !== roots.size || [...roots].some((root) => !threadRoots.has(root)))
	) {
		bad("GitHub's inline comments did not match its review threads.");
		inlineVerified = false;
	}
	for (const failed of [issue.failure, inline.failure]) {
		if (failed) {
			evidence.failures.push(failed);
			evidence.verification ??= "Could not verify GitHub discussion threads.";
		}
	}
	evidence.comments = messages.filter((comment) => inlineVerified || comment.threaded === false);
	evidence.latestActivity = latestDate(
		messages.map((comment) => comment.updatedAt),
		evidence.latestActivity,
	);
}

export function githubRepository(host: HostReader, tracked: WorkTrackedRepository): RepositoryReader {
	const repo = `/repos/${encodeURIComponent(tracked.namespace)}/${encodeURIComponent(tracked.repo)}`;
	const pulls = `${repo}/pulls`;
	const listed = new Map<number, RawPull>();
	return {
		list: () => githubPages(host, pulls, { state: "open" }, { repositoryList: true }),
		parseOpen(value) {
			const parsed = pull.safeParse(value);
			if (!parsed.success || parsed.data.state !== "open") return null;
			if (!listed.has(parsed.data.number)) listed.set(parsed.data.number, parsed.data);
			return parsePull(parsed.data);
		},
		async state(number) {
			const response = await host.request(`${pulls}/${number}`);
			if (!response.ok) return response;
			const known = minimum.safeParse(response.value.body);
			if (!known.success || known.data.number !== number)
				return invalid("GitHub could not verify the pull request state.");
			const detail = pull.safeParse(response.value.body);
			const evidence = detail.success ? pullRequestEvidence(parsePull(detail.data)) : null;
			return { ok: true, value: { state: state(known.data), evidence } };
		},
		async read(pr) {
			const path = `${pulls}/${pr.number}`;
			const evidence = pullRequestEvidence(pr);
			const detail = await host.request(path);
			const parsed = detail.ok ? pull.safeParse(detail.value.body) : null;
			const closed = detail.ok ? minimum.safeParse(detail.value.body) : null;
			if (closed?.success && closed.data.number === pr.number && closed.data.state === "closed") {
				const base = parsed?.success ? parsePull(parsed.data) : pr;
				return pullRequestEvidence({
					...base,
					state: state(closed.data),
					updatedAt: Math.max(base.updatedAt, closed.data.closed_at ?? closed.data.merged_at ?? 0),
				});
			}
			const canUseDetail = parsed?.success && parsed.data.number === pr.number;
			if (!canUseDetail) {
				evidence.failures.push(
					detail.ok ? invalid("GitHub returned invalid pull request details.").failure : detail.failure,
				);
				evidence.verification = "Could not verify GitHub pull request details.";
			}
			const rawPull = canUseDetail ? parsed.data : listed.get(pr.number);
			if (!rawPull) return evidence;
			evidence.pr = parsePull(rawPull);
			evidence.latestActivity = evidence.pr.updatedAt;
			if (rawPull.mergeable === false || rawPull.mergeable_state === "dirty")
				evidence.blockers.push(blocker("conflicts", "Merge conflicts"));
			await readReviewers(host, path, rawPull, evidence);
			const metadata = await githubReviewMetadata(host, tracked, evidence);
			if (!metadata.ok) {
				evidence.failures.push(metadata.failure);
				evidence.verification ??= "Could not verify GitHub review requirements or thread resolution.";
			} else {
				if (metadata.value.decision === "REVIEW_REQUIRED")
					evidence.blockers.push(blocker("missing_approvals", "GitHub requires additional review approval"));
				if (metadata.value.decision === "CHANGES_REQUESTED")
					evidence.blockers.push(blocker("changes_requested", "GitHub reports changes requested"));
			}
			if (
				evidence.reviewers.some((reviewer) => reviewer.status === "needs_work") &&
				!evidence.blockers.some((block) => block.kind === "changes_requested")
			) {
				evidence.blockers.push(blocker("changes_requested", "A reviewer requested changes"));
			}
			await readComments(host, repo, path, metadata.ok ? metadata.value.threadRoots : null, evidence);
			await githubChecks(host, repo, evidence);
			return evidence;
		},
	};
}

export async function githubIdentity(host: HostReader): Promise<Read<string>> {
	const response = await host.request("/user");
	if (!response.ok) return response;
	const user = githubUser.safeParse(response.value.body);
	return user.success ? { ok: true, value: user.data.login } : invalid("GitHub returned an invalid account response.");
}
