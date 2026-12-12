import { z } from "zod";
import type { WorkActionExecutionResult } from "../types.js";
import type { PullRequestActionPayload as PullRequestPayload } from "../work-action-targets.js";
import type { InlineAnchor, PullRequestTarget } from "./git-target.js";
import { draftInlineReview, resolveGitHubThread } from "./github-review.js";
import { blocked, failed, numericId, record, succeeded, unknown } from "./http.js";

export const GITHUB_REQUEST_CHANGES_BODY = "Changes requested.";
export type GitHubTarget = PullRequestTarget & { graphql: string };

const reviewHead = z.object({ state: z.string(), head: z.object({ sha: z.string() }) });

function resultLink(web: string, fragment: string, body: unknown): string {
	const id = numericId(record(body).id);
	return id === null ? web : `${web}#${fragment}${id}`;
}

async function setStatus(
	target: GitHubTarget,
	pull: string,
	payload: Extract<PullRequestPayload, { kind: "pr_review_status" }>,
): Promise<WorkActionExecutionResult> {
	if (payload.status === "unapproved") return blocked("GitHub does not support clearing your review status this way.");
	const read = await target.http("read", { method: "GET", url: pull });
	if (!read.ok) return read.result;
	const head = reviewHead.safeParse(read.value);
	if (!head.success) return blocked("GitHub did not provide a verifiable pull request head.");
	if (head.data.state !== "open") return blocked("The pull request is no longer open.");
	if (head.data.head.sha.toLowerCase() !== payload.commit.toLowerCase()) {
		return blocked("The pull request head moved. Review the new commit before approving another action.");
	}
	const response = await target.http("write", {
		method: "POST",
		url: `${pull}/reviews`,
		body:
			payload.status === "approved"
				? { event: "APPROVE", commit_id: payload.commit }
				: { event: "REQUEST_CHANGES", commit_id: payload.commit, body: GITHUB_REQUEST_CHANGES_BODY },
	});
	return response.ok ? succeeded(resultLink(target.web, "pullrequestreview-", response.value)) : response.result;
}

export async function executeGitHub(
	target: GitHubTarget,
	payload: PullRequestPayload,
	anchor: InlineAnchor | null,
	practice: boolean,
): Promise<WorkActionExecutionResult> {
	const pull = `${target.rest}/pulls/${payload.number}`;
	switch (payload.kind) {
		case "pr_comment": {
			if (practice) {
				if (anchor) return draftInlineReview(target, pull, anchor, payload.text);
				// Omitting event creates an unpublished GitHub review, not an issue comment.
				const pending = await target.http("write", {
					method: "POST",
					url: `${pull}/reviews`,
					body: { body: payload.text },
				});
				if (!pending.ok) return pending.result;
				if (record(pending.value).state !== "PENDING") {
					return unknown("GitHub did not confirm a pending review. Check the pull request before trying again.");
				}
				return succeeded(
					resultLink(target.web, "pullrequestreview-", pending.value),
					"Saved as a pending review. Open GitHub to submit it when ready.",
				);
			}
			const response = await target.http(
				"write",
				anchor
					? {
							method: "POST",
							url: `${pull}/comments`,
							body: {
								body: payload.text,
								commit_id: anchor.commit,
								path: anchor.path,
								line: anchor.line,
								side: "RIGHT",
							},
						}
					: {
							method: "POST",
							url: `${target.rest}/issues/${payload.number}/comments`,
							body: { body: payload.text },
						},
			);
			return response.ok
				? succeeded(resultLink(target.web, anchor ? "discussion_r" : "issuecomment-", response.value))
				: response.result;
		}
		case "pr_reply": {
			const parent = numericId(payload.parentCommentId);
			if (!parent) return failed("The GitHub parent review comment ID is invalid.");
			const response = await target.http("write", {
				method: "POST",
				url: `${pull}/comments/${parent}/replies`,
				body: { body: payload.text },
			});
			return response.ok ? succeeded(resultLink(target.web, "discussion_r", response.value)) : response.result;
		}
		case "pr_review_status":
			return setStatus(target, pull, payload);
		case "pr_resolve_thread":
			return resolveGitHubThread(target, payload);
		case "pr_task":
			return blocked("GitHub has no pull request blocking tasks.");
	}
}
