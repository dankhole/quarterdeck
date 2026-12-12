import { z } from "zod";
import type { WorkActionExecutionResult } from "../types.js";
import type { InlineAnchor, PullRequestPayload } from "./git-target.js";
import type { GitHubTarget } from "./github.js";
import { blocked, type Checked, failed, numericId, record, succeeded, unknown } from "./http.js";

const draftReview = `mutation WorkDraftReview($input: AddPullRequestReviewInput!) {
  addPullRequestReview(input: $input) { pullRequestReview { state } }
}`;
const lookupThreads = `query WorkReviewThreads($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 50, after: $after) {
        nodes { id isResolved comments(first: 1) { nodes { id } } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;
const resolveReviewThread = `mutation WorkResolveThread($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } }
}`;

const threadPage = z.object({
	nodes: z.array(
		z.object({
			id: z.string().min(1),
			isResolved: z.boolean(),
			comments: z.object({
				nodes: z.array(z.object({ id: z.string() })),
			}),
		}),
	),
	pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() }),
});

async function graphql(
	target: GitHubTarget,
	phase: "read" | "write",
	query: string,
	variables: Record<string, unknown>,
): Promise<Checked<unknown>> {
	const response = await target.http(phase, { method: "POST", url: target.graphql, body: { query, variables } });
	if (!response.ok) return response;
	const envelope = record(response.value);
	if (envelope.data && (!Array.isArray(envelope.errors) || envelope.errors.length === 0)) {
		return { ok: true, value: envelope.data };
	}
	const errors = Array.isArray(envelope.errors) ? envelope.errors.map(record) : [];
	const knownCodes = errors.map((err) => err.type ?? record(err.extensions).code);
	if (!envelope.data && knownCodes.length > 0) {
		if (knownCodes.every((code) => code === "NOT_FOUND"))
			return { ok: false, result: blocked("The GitHub destination no longer exists.") };
		if (
			knownCodes.every(
				(code) =>
					code === "FORBIDDEN" ||
					code === "UNAUTHORIZED" ||
					code === "UNPROCESSABLE" ||
					code === "GRAPHQL_VALIDATION_FAILED",
			)
		) {
			return {
				ok: false,
				result: failed("GitHub rejected the request. Check the destination and credential permissions."),
			};
		}
	}
	return {
		ok: false,
		result:
			phase === "read"
				? failed("GitHub did not return the information needed to send this action.")
				: unknown("GitHub did not confirm the write. Check the pull request before trying again."),
	};
}

export async function draftInlineReview(
	target: GitHubTarget,
	pull: string,
	anchor: InlineAnchor,
	text: string,
): Promise<WorkActionExecutionResult> {
	const read = await target.http("read", { method: "GET", url: pull });
	if (!read.ok) return read.result;
	const id = record(read.value).node_id;
	if (typeof id !== "string" || !id)
		return blocked("GitHub did not provide the pull request ID needed for a pending review.");
	// `position` in the REST pending-review API is a diff offset, not the approved file line.
	const created = await graphql(target, "write", draftReview, {
		input: {
			pullRequestId: id,
			commitOID: anchor.commit,
			threads: [{ body: text, path: anchor.path, line: anchor.line, side: "RIGHT" }],
		},
	});
	if (!created.ok) return created.result;
	const review = record(record(record(created.value).addPullRequestReview).pullRequestReview);
	return review.state === "PENDING"
		? succeeded(target.web, "Saved as a pending review. Open GitHub to submit it when ready.")
		: unknown("GitHub did not confirm a pending review. Check the pull request before trying again.");
}

async function rootCommentNode(target: GitHubTarget, id: string): Promise<Checked<string>> {
	const read = await target.http("read", { method: "GET", url: `${target.rest}/pulls/comments/${id}` });
	if (!read.ok) return read;
	const comment = record(read.value);
	const parent = numericId(comment.in_reply_to_id);
	if (parent !== null && parent !== id) {
		// GitHub REST replies have one level of nesting. Resolve their root, then verify it is on this pull request.
		const root = await target.http("read", { method: "GET", url: `${target.rest}/pulls/comments/${parent}` });
		if (!root.ok) return root;
		const node = record(root.value).node_id;
		if (typeof node === "string" && node) return { ok: true, value: node };
	} else if (typeof comment.node_id === "string" && comment.node_id) {
		return { ok: true, value: comment.node_id };
	}
	return { ok: false, result: blocked("GitHub could not identify the review comment's thread.") };
}

export async function resolveGitHubThread(
	target: GitHubTarget,
	{ namespace, repo, number, commentId }: Extract<PullRequestPayload, { kind: "pr_resolve_thread" }>,
): Promise<WorkActionExecutionResult> {
	if (!commentId || number > 2_147_483_647) return failed("The GitHub review comment destination is invalid.");
	const id = numericId(commentId);
	const root = id ? await rootCommentNode(target, id) : { ok: true as const, value: commentId };
	if (!root.ok) return root.result;
	let after: string | null = null;
	const cursors = new Set<string>();
	for (let page = 0; page < 20; page++) {
		const read = await graphql(target, "read", lookupThreads, { owner: namespace, repo, number, after });
		if (!read.ok) return read.result;
		const pr = record(record(record(read.value).repository).pullRequest);
		const threads = threadPage.safeParse(pr.reviewThreads);
		if (!threads.success)
			return blocked("GitHub could not verify that this review thread belongs to the approved pull request.");
		const thread = threads.data.nodes.find(
			(node) => node.id === root.value || node.comments.nodes[0]?.id === root.value,
		);
		if (thread) {
			const link = id ? `${target.web}#discussion_r${id}` : target.web;
			if (thread.isResolved) return succeeded(link, "The thread was already resolved.");
			const update = await graphql(target, "write", resolveReviewThread, { threadId: thread.id });
			if (!update.ok) return update.result;
			const changed = record(record(record(update.value).resolveReviewThread).thread);
			return changed.id === thread.id && changed.isResolved === true
				? succeeded(link)
				: unknown("GitHub did not confirm that the thread was resolved. Check it before trying again.");
		}
		if (!threads.data.pageInfo.hasNextPage) return blocked("The review thread was not found on this pull request.");
		const next = threads.data.pageInfo.endCursor;
		if (!next || cursors.has(next)) break;
		cursors.add(next);
		after = next;
	}
	return blocked("GitHub did not return enough review threads to verify the approved destination.");
}
