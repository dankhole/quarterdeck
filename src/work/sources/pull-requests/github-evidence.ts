import { z } from "zod";
import type { WorkTrackedRepository } from "../../../core/api/work.js";
import type { WorkSourceFailure } from "../../types.js";
import type { HostReader } from "./http.js";
import { blocker, invalid, type PullRequestEvidence, type Read } from "./model.js";
import { githubPages, MAX_DETAIL_PAGES } from "./pagination.js";

export const githubDate = z.iso.datetime({ offset: true }).transform((value) => Date.parse(value));
export const githubUser = z.object({
	login: z.string().min(1),
	type: z.string().optional(),
	name: z.string().nullish(),
});

const statuses = z.object({
	id: z.number().int().positive(),
	context: z.string().min(1),
	state: z.enum(["error", "failure", "pending", "success"]),
	updated_at: githubDate.optional(),
});
const checkRun = z.object({
	id: z.number().int().positive(),
	head_sha: z.string(),
	status: z.enum(["queued", "in_progress", "completed", "waiting", "requested", "pending"]),
	conclusion: z
		.enum([
			"action_required",
			"cancelled",
			"failure",
			"neutral",
			"skipped",
			"stale",
			"startup_failure",
			"success",
			"timed_out",
		])
		.nullable(),
	started_at: githubDate.nullish(),
	completed_at: githubDate.nullish(),
});

export async function githubChecks(host: HostReader, repo: string, evidence: PullRequestEvidence): Promise<void> {
	const head = evidence.pr.head;
	const commit = `${repo}/commits/${encodeURIComponent(head)}`;
	const commits = await githubPages(host, `${commit}/statuses`);
	const runs = await githubPages(host, `${commit}/check-runs`, { filter: "latest" }, { envelope: "check_runs" });
	if (commits.failure) evidence.failures.push(commits.failure);
	if (runs.failure) evidence.failures.push(runs.failure);
	let pending = 0;
	let failed = 0;
	const contexts = new Set<string>();
	const statusIds = new Set<number>();
	for (const raw of commits.values) {
		const parsed = statuses.safeParse(raw);
		if (!parsed.success || statusIds.has(parsed.data.id)) {
			evidence.failures.push(invalid("GitHub returned inconsistent commit statuses.").failure);
			continue;
		}
		const { id, state, context, updated_at } = parsed.data;
		statusIds.add(id);
		// GitHub returns newest first; an older status in the same context is superseded.
		if (contexts.has(context)) continue;
		contexts.add(context);
		if (state === "error" || state === "failure") failed++;
		if (state === "pending") pending++;
		evidence.latestActivity = Math.max(evidence.latestActivity, updated_at ?? 0);
	}
	const ids = new Set<number>();
	for (const raw of runs.values) {
		const parsed = checkRun.safeParse(raw);
		if (!parsed.success || ids.has(parsed.data.id) || parsed.data.head_sha !== head) {
			evidence.failures.push(invalid("GitHub returned inconsistent check runs for this commit.").failure);
			continue;
		}
		const { id, status, conclusion, completed_at, started_at } = parsed.data;
		ids.add(id);
		if (status !== "completed") pending++;
		else if (conclusion === null)
			evidence.failures.push(invalid("A completed GitHub check omitted its conclusion.").failure);
		else if (
			["action_required", "cancelled", "failure", "stale", "startup_failure", "timed_out"].includes(conclusion)
		)
			failed++;
		evidence.latestActivity = Math.max(evidence.latestActivity, completed_at ?? started_at ?? 0);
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

// REST exposes comment parents, but not resolution or the branch's aggregate review decision.
const REVIEW_QUERY = `query QuarterdeckWorkReview($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      headRefOid reviewDecision
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved comments(first: 1) { nodes { id } } }
      }
    }
  }
}`;
const moreReview = z.object({
	data: z.object({
		repository: z.object({
			pullRequest: z.object({
				headRefOid: z.string(),
				reviewDecision: z.enum(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"]).nullable(),
				reviewThreads: z.object({
					pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
					nodes: z.array(
						z.object({
							isResolved: z.boolean(),
							comments: z.object({ nodes: z.array(z.object({ id: z.string().min(1) })) }),
						}),
					),
				}),
			}),
		}),
	}),
});
const graphErrors = z.object({
	errors: z
		.array(
			z.object({ type: z.string().optional(), extensions: z.object({ code: z.string().optional() }).optional() }),
		)
		.optional(),
});

export async function githubReviewMetadata(
	host: HostReader,
	tracked: WorkTrackedRepository,
	evidence: PullRequestEvidence,
): Promise<
	Read<{
		decision: z.infer<typeof moreReview>["data"]["repository"]["pullRequest"]["reviewDecision"];
		threadRoots: Map<string, boolean>;
	}>
> {
	const threadRoots = new Map<string, boolean>();
	const cursors = new Set<string>();
	let after: string | null = null;
	let decision: z.infer<typeof moreReview>["data"]["repository"]["pullRequest"]["reviewDecision"] = null;
	for (let page = 0; page < MAX_DETAIL_PAGES; page++) {
		const response = await host.request("/graphql", {
			graphql: {
				query: REVIEW_QUERY,
				variables: { owner: tracked.namespace, repo: tracked.repo, number: evidence.pr.number, after },
			},
		});
		if (!response.ok) return response;
		const errors = graphErrors.safeParse(response.value.body);
		if (errors.data?.errors?.some((error) => (error.type ?? error.extensions?.code) === "RATE_LIMITED")) {
			const failure: WorkSourceFailure = {
				kind: "rate_limited",
				message: "GitHub rate limit reached.",
				retryAfterMs: null,
			};
			host.stop(failure);
			return { ok: false, failure };
		}
		const parsed = moreReview.safeParse(response.value.body);
		if (errors.data?.errors?.length || !parsed.success)
			return invalid("GitHub did not return review requirements and thread resolution.");
		const pull = parsed.data.data.repository.pullRequest;
		if (pull.headRefOid !== evidence.pr.head || (page > 0 && decision !== pull.reviewDecision)) {
			return invalid("GitHub review data changed while reading the pull request.");
		}
		decision = pull.reviewDecision;
		for (const node of pull.reviewThreads.nodes) {
			const root = node.comments.nodes[0]?.id;
			if (!root || threadRoots.has(root)) return invalid("GitHub returned incomplete or repeated review threads.");
			threadRoots.set(root, node.isResolved);
		}
		const { endCursor, hasNextPage } = pull.reviewThreads.pageInfo;
		if (!hasNextPage) return { ok: true, value: { decision, threadRoots } };
		if (!endCursor || cursors.has(endCursor))
			return invalid("GitHub review threads have a missing or repeated cursor.");
		cursors.add(endCursor);
		after = endCursor;
	}
	return invalid("GitHub review thread pagination reached the safety limit.");
}
