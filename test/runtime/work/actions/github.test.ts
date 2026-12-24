import { describe, expect, it } from "vitest";
import { head, httpError, ok, oldHead, pr, setup } from "./fixtures.js";

const api = "https://code.example.com/context/api";
const repo = `${api}/v3/repos/ACME/sample`;
const pull = `${repo}/pulls/42`;
const prComment = {
	...pr,
	kind: "pr_comment",
	text: "Thanks for this!\n\nOne question:",
	path: null,
	line: null,
	commit: null,
} as const;
const comment = { ...prComment, path: "src/example.ts", line: 7, commit: head };

describe("GitHub Work actions", () => {
	it("posts a general PR comment using the issue-comments API", async () => {
		const fixture = setup(prComment, [ok({ id: 10, html_url: "https://untrusted.example.com/" })]);
		expect(await fixture.execute()).toMatchObject({
			status: "succeeded",
			resultUrl: "https://code.example.com/context/ACME/sample/pull/42#issuecomment-10",
		});
		expect(fixture.request).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ method: "POST", url: `${repo}/issues/42/comments`, body: { body: prComment.text } }),
		);
	});

	it("blocks before posting if the GitHub token acts as another account", async () => {
		const fixture = setup(prComment, [], { identity: ok({ login: "bob" }) });
		expect(await fixture.execute()).toMatchObject({ status: "blocked" });
		expect(fixture.identityRequest).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ method: "GET", url: `${api}/v3/user` }),
		);
		expect(fixture.request).not.toHaveBeenCalled();
	});

	it("posts a review comment against the explicit commit, path, and destination line", async () => {
		const fixture = setup(comment, [ok({ id: 20 })]);
		expect(await fixture.execute()).toMatchObject({
			status: "succeeded",
			resultUrl: expect.stringMatching(/#discussion_r20$/),
		});
		expect(fixture.request).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				method: "POST",
				url: `${pull}/comments`,
				body: {
					body: comment.text,
					commit_id: head,
					path: comment.path,
					line: comment.line,
					side: "RIGHT",
				},
			}),
		);
	});

	it("replies to the approved review comment", async () => {
		const fixture = setup({ ...pr, kind: "pr_reply", parentCommentId: "20", text: "Fixed in the next commit." }, [
			ok({ id: 21 }),
		]);
		expect(await fixture.execute()).toMatchObject({
			status: "succeeded",
			resultUrl: expect.stringMatching(/#discussion_r21$/),
		});
		expect(fixture.request).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				method: "POST",
				url: `${pull}/comments/20/replies`,
				body: { body: "Fixed in the next commit." },
			}),
		);
	});

	it("does not turn an unsupported thread reply into a top-level comment", async () => {
		const fixture = setup({ ...pr, kind: "pr_reply", parentCommentId: "issue:20", text: "Thanks!" }, []);
		expect(await fixture.execute()).toMatchObject({ status: "blocked" });
		expect(fixture.request).not.toHaveBeenCalled();
	});

	it.each([
		["approved", { event: "APPROVE", commit_id: head }],
		["needs_work", { event: "REQUEST_CHANGES", commit_id: head, body: "Changes requested." }],
	] as const)("posts %s after a fresh open-PR head read", async (status, body) => {
		const fixture = setup({ ...pr, kind: "pr_review_status", status, commit: head }, [
			ok({ state: "open", head: { sha: head } }),
			ok({ id: 20 }),
		]);
		if ("body" in body) expect(fixture.action.preview.endsWith(`\n\n${body.body}`)).toBe(true);
		expect(await fixture.execute()).toMatchObject({ status: "succeeded" });
		expect(fixture.request).toHaveBeenNthCalledWith(1, expect.objectContaining({ method: "GET", url: pull }));
		expect(fixture.request).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ method: "POST", url: `${pull}/reviews`, body }),
		);
	});

	it("blocks a review against a stale head", async () => {
		const fixture = setup({ ...pr, kind: "pr_review_status", status: "approved", commit: oldHead }, [
			ok({ state: "open", head: { sha: head } }),
		]);
		expect(await fixture.execute()).toMatchObject({
			status: "blocked",
			message: expect.stringContaining("head moved"),
		});
		expect(fixture.request).toHaveBeenCalledTimes(1);
	});

	it("blocks unapproval rather than substituting a different review action", async () => {
		const fixture = setup({ ...pr, kind: "pr_review_status", status: "unapproved", commit: head }, []);
		expect(await fixture.execute()).toMatchObject({ status: "blocked" });
		expect(fixture.request).not.toHaveBeenCalled();
	});

	it("resolves the matching review thread ID on the approved pull request", async () => {
		const fixture = setup({ ...pr, kind: "pr_resolve_thread", commentId: "21" }, [
			ok({ node_id: "reply-node", in_reply_to_id: 20 }),
			ok({ node_id: "root-node" }),
			ok({
				data: {
					repository: {
						pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: true, endCursor: "next" } } },
					},
				},
			}),
			ok({
				data: {
					repository: {
						pullRequest: {
							reviewThreads: {
								nodes: [{ id: "thread-node", isResolved: false, comments: { nodes: [{ id: "root-node" }] } }],
								pageInfo: { hasNextPage: false },
							},
						},
					},
				},
			}),
			ok({ data: { resolveReviewThread: { thread: { id: "thread-node", isResolved: true } } } }),
		]);
		expect(await fixture.execute()).toMatchObject({
			status: "succeeded",
			resultUrl: expect.stringMatching(/#discussion_r21$/),
		});
		expect(fixture.request).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ method: "GET", url: `${repo}/pulls/comments/21` }),
		);
		expect(fixture.request).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ method: "GET", url: `${repo}/pulls/comments/20` }),
		);
		expect(fixture.request).toHaveBeenNthCalledWith(
			4,
			expect.objectContaining({
				method: "POST",
				url: `${api}/graphql`,
				body: {
					query: expect.stringContaining("reviewThreads"),
					variables: { owner: "ACME", repo: "sample", number: 42, after: "next" },
				},
			}),
		);
		expect(fixture.request).toHaveBeenNthCalledWith(
			5,
			expect.objectContaining({
				method: "POST",
				url: `${api}/graphql`,
				body: {
					query: expect.stringContaining("resolveReviewThread"),
					variables: { threadId: "thread-node" },
				},
			}),
		);
	});

	it("never sends the resolution mutation for a thread outside the approved pull request", async () => {
		const fixture = setup({ ...pr, kind: "pr_resolve_thread", commentId: "20" }, [
			ok({ node_id: "some-other-pr-comment" }),
			ok({
				data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } },
			}),
		]);
		expect(await fixture.execute()).toMatchObject({ status: "blocked" });
		expect(fixture.request).toHaveBeenCalledTimes(2);
	});

	it("does not confuse a read-only GraphQL POST timeout with an ambiguous write", async () => {
		const fixture = setup({ ...pr, kind: "pr_resolve_thread", commentId: "20" }, [
			ok({ node_id: "comment-node" }),
			{ kind: "timeout" },
		]);
		expect(await fixture.execute()).toMatchObject({ status: "failed" });
		expect(fixture.request).toHaveBeenCalledTimes(2);
	});

	it("blocks unsupported GitHub tasks without reading credentials or writing", async () => {
		const fixture = setup({ ...pr, kind: "pr_task", parentCommentId: null, text: "Fix this." }, []);
		expect(await fixture.execute()).toMatchObject({ status: "blocked" });
		expect(fixture.request).not.toHaveBeenCalled();
		expect(fixture.read).not.toHaveBeenCalled();
	});

	it("creates a pending review, never a public issue comment, in practice mode", async () => {
		const fixture = setup(prComment, [ok({ state: "PENDING", id: 20 })], { practice: true });
		expect(fixture.executor.practiceVariant(prComment)).toBe("draft");
		expect(await fixture.execute()).toMatchObject({
			status: "succeeded",
			message: expect.stringContaining("pending"),
		});
		expect(fixture.request).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ method: "POST", url: `${pull}/reviews`, body: { body: prComment.text } }),
		);
	});

	it("creates a pending inline review using a file line, not a diff offset", async () => {
		const fixture = setup(
			comment,
			[
				ok({ node_id: "pull-node" }),
				ok({ data: { addPullRequestReview: { pullRequestReview: { state: "PENDING" } } } }),
			],
			{ practice: true },
		);
		expect(await fixture.execute()).toMatchObject({ status: "succeeded" });
		expect(fixture.request).toHaveBeenNthCalledWith(1, expect.objectContaining({ method: "GET", url: pull }));
		expect(fixture.request).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				method: "POST",
				url: `${api}/graphql`,
				body: {
					query: expect.stringContaining("addPullRequestReview"),
					variables: {
						input: {
							pullRequestId: "pull-node",
							commitOID: head,
							threads: [{ body: comment.text, path: comment.path, line: comment.line, side: "RIGHT" }],
						},
					},
				},
			}),
		);
	});

	it("does not publish on practice-mode rejection", async () => {
		const fixture = setup(comment, [ok({ node_id: "pull-node" }), httpError(422)], { practice: true });
		expect(await fixture.execute()).toMatchObject({ status: "failed" });
		expect(fixture.request).toHaveBeenCalledTimes(2);
	});

	it.each(["..", "../outside", "a%2fb"])("does not allow ambiguous repository paths: %s", async (namespace) => {
		const fixture = setup({ ...prComment, namespace }, []);
		expect(await fixture.execute()).toMatchObject({ status: "failed" });
		expect(fixture.request).not.toHaveBeenCalled();
	});
});
