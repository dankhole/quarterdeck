import { z } from "zod";
import type { WorkActionExecutionResult } from "../types.js";
import type { PullRequestActionPayload as PullRequestPayload } from "../work-action-targets.js";
import { type InlineAnchor, isCommit, type PullRequestTarget } from "./git-target.js";
import { blocked, type Checked, failed, numericId, record, succeeded, unknown } from "./http.js";

const reviewHead = z.object({
	state: z.string(),
	version: z.number().int().nonnegative(),
	fromRef: z.object({ latestCommit: z.string() }),
});
const pendingPage = z.object({ values: z.array(z.unknown()), isLastPage: z.boolean() });
const commentState = z.object({ version: z.number().int().nonnegative(), threadResolved: z.boolean() });
const filePath = z.object({ toString: z.string() });
const commitDiff = z.object({
	fromHash: z.string(),
	toHash: z.string(),
	diffs: z.array(
		z.object({
			source: filePath.nullish(),
			destination: filePath.nullish(),
			hunks: z.array(
				z.object({
					segments: z.array(
						z.object({
							type: z.enum(["ADDED", "CONTEXT", "REMOVED"]),
							lines: z.array(z.object({ destination: z.number() })),
						}),
					),
				}),
			),
		}),
	),
});

/** Use Bitbucket's actual diff metadata, not an assumed added-line type or a guessed base hash. */
async function lineAnchor(target: PullRequestTarget, { path, line, commit }: InlineAnchor): Promise<Checked<object>> {
	const encoded = path.split("/").map(encodeURIComponent).join("/");
	const response = await target.http("read", {
		method: "GET",
		url: `${target.rest}/diff/${encoded}?diffType=COMMIT&untilId=${encodeURIComponent(commit)}`,
	});
	if (!response.ok) return response;
	const parsed = commitDiff.safeParse(response.value);
	if (
		!parsed.success ||
		!isCommit(parsed.data.fromHash) ||
		parsed.data.toHash.toLowerCase() !== commit.toLowerCase()
	) {
		return { ok: false, result: blocked("Bitbucket could not verify the diff at the approved commit.") };
	}
	for (const diff of parsed.data.diffs) {
		if (diff.destination?.toString !== path) continue;
		for (const hunk of diff.hunks) {
			for (const segment of hunk.segments) {
				if (segment.type === "REMOVED" || !segment.lines.some((entry) => entry.destination === line)) continue;
				const srcPath = diff.source?.toString;
				return {
					ok: true,
					value: {
						diffType: "COMMIT",
						fromHash: parsed.data.fromHash,
						toHash: parsed.data.toHash,
						path,
						line,
						fileType: "TO",
						lineType: segment.type,
						...(srcPath && srcPath !== path ? { srcPath } : {}),
					},
				};
			}
		}
	}
	return { ok: false, result: blocked("The approved line is not on the destination side of this commit's diff.") };
}

function commentUrl(web: string, id: string | null): string {
	return id === null ? web : `${web}?commentId=${id}`;
}

async function postComment(
	target: PullRequestTarget,
	payload: Extract<PullRequestPayload, { kind: "pr_comment" | "pr_reply" | "pr_task" }>,
	anchor: InlineAnchor | null,
	practice: boolean,
): Promise<WorkActionExecutionResult> {
	let inline: object | undefined;
	if (anchor) {
		const result = await lineAnchor(target, anchor);
		if (!result.ok) return result.result;
		inline = result.value;
	}
	const rawParent = "parentCommentId" in payload ? payload.parentCommentId : null;
	const parentId = numericId(rawParent);
	if (rawParent !== null && (parentId === null || !Number.isSafeInteger(Number(parentId)))) {
		return failed("The parent comment ID is invalid.");
	}
	if (practice) {
		// Older Server releases may ignore unknown fields. Do not send `PENDING` without verifying the review API exists.
		const review = await target.http("read", { method: "GET", url: `${target.rest}/review?limit=1` });
		if (!review.ok) return review.result;
		if (!pendingPage.safeParse(review.value).success)
			return blocked("This Bitbucket host did not confirm pending review support.");
	}
	const task = payload.kind === "pr_task";
	const response = await target.http("write", {
		method: "POST",
		url: `${target.rest}/${task ? "blocker-comments" : "comments"}`,
		body: {
			text: payload.text,
			...(inline ? { anchor: inline } : {}),
			...(parentId ? { parent: { id: Number(parentId) } } : {}),
			...(task ? { severity: "BLOCKER" } : {}),
			...(practice ? { state: "PENDING" } : {}),
		},
	});
	if (!response.ok) return response.result;
	const comment = record(response.value);
	if (practice && comment.state !== "PENDING") {
		return unknown("Bitbucket did not confirm the comment is private. Check the pull request before trying again.");
	}
	return succeeded(
		commentUrl(target.web, numericId(comment.id)),
		practice ? "Saved as a pending review comment." : null,
	);
}

async function setStatus(
	target: PullRequestTarget,
	payload: Extract<PullRequestPayload, { kind: "pr_review_status" }>,
): Promise<WorkActionExecutionResult> {
	const user = target.host.username.trim();
	if (!/^[a-z0-9_.@~-]+$/i.test(user) || user === "." || user === "..")
		return failed("The Bitbucket participant username is invalid.");
	const response = await target.http("read", { method: "GET", url: target.rest });
	if (!response.ok) return response.result;
	const head = reviewHead.safeParse(response.value);
	if (!head.success) return blocked("Bitbucket did not provide a verifiable pull request head and version.");
	if (head.data.state !== "OPEN") return blocked("The pull request is no longer open.");
	if (head.data.fromRef.latestCommit.toLowerCase() !== payload.commit.toLowerCase()) {
		return blocked("The pull request head moved. Review the new commit before approving another action.");
	}
	const updated = await target.http("write", {
		method: "PUT",
		url: `${target.rest}/participants/${encodeURIComponent(user)}?version=${head.data.version}`,
		body: { status: payload.status.toUpperCase(), lastReviewedCommit: head.data.fromRef.latestCommit },
	});
	if (!updated.ok) return updated.result;
	const reviewed = record(updated.value).lastReviewedCommit;
	if (
		payload.status !== "unapproved" &&
		typeof reviewed === "string" &&
		reviewed.toLowerCase() !== payload.commit.toLowerCase()
	) {
		return unknown("Bitbucket returned a different reviewed commit. Check the review before trying again.");
	}
	return succeeded(target.web);
}

async function resolveThread(target: PullRequestTarget, commentId: string): Promise<WorkActionExecutionResult> {
	const id = numericId(commentId);
	if (!id) return failed("The Bitbucket comment ID is invalid.");
	const url = `${target.rest}/comments/${id}`;
	const read = await target.http("read", { method: "GET", url });
	if (!read.ok) return read.result;
	const comment = commentState.safeParse(read.value);
	if (!comment.success) return blocked("Bitbucket did not provide the comment version and thread state.");
	const resultUrl = commentUrl(target.web, id);
	if (comment.data.threadResolved) return succeeded(resultUrl, "The thread was already resolved.");
	const update = await target.http("write", {
		method: "PUT",
		url,
		body: { version: comment.data.version, threadResolved: true },
	});
	if (!update.ok) return update.result;
	return record(update.value).threadResolved === true
		? succeeded(resultUrl)
		: unknown("Bitbucket did not confirm that the thread was resolved. Check it before trying again.");
}

export function executeBitbucket(
	target: PullRequestTarget,
	payload: PullRequestPayload,
	anchor: InlineAnchor | null,
	practice: boolean,
): Promise<WorkActionExecutionResult> {
	switch (payload.kind) {
		case "pr_comment":
		case "pr_reply":
		case "pr_task":
			return postComment(target, payload, anchor, practice);
		case "pr_review_status":
			return setStatus(target, payload);
		case "pr_resolve_thread":
			return resolveThread(target, payload.commentId);
	}
}
