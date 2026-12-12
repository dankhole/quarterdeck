import { describe, expect, it } from "vitest";
import { head, httpError, ok, oldHead, pr, secret, setup } from "./fixtures.js";

const options = { provider: "bitbucket_server" } as const;
const base = "https://code.example.com/context/rest/api/latest/projects/ACME/repos/sample/pull-requests/42";
const general = {
	...pr,
	kind: "pr_comment",
	text: "  Keep this text\n\nexactly.  ",
	path: null,
	line: null,
	commit: null,
} as const;
const readHead = ok({ state: "OPEN", version: 5, fromRef: { latestCommit: head } });

describe("Bitbucket Server Work actions", () => {
	it("previews destination, identity, and the exact text and posts a general comment", async () => {
		const fixture = setup(general, [ok({ id: 77 })], options);
		expect(fixture.action.preview).toBe(
			`Post a comment on https://code.example.com/context · ACME/sample PR #42 as alice.\n\n${general.text}`,
		);
		expect(await fixture.execute()).toMatchObject({
			status: "succeeded",
			resultUrl:
				"https://code.example.com/context/projects/ACME/repos/sample/pull-requests/42/overview?commentId=77",
		});
		expect(fixture.request).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				method: "POST",
				url: `${base}/comments`,
				body: { text: general.text },
				headers: { Accept: "application/json", Authorization: `Bearer ${secret}` },
			}),
		);
		expect(fixture.read).toHaveBeenCalledExactlyOnceWith("git_host:git", { signal: fixture.context.signal });
	});

	it("blocks before posting if the server cannot verify the configured user", async () => {
		const fixture = setup(general, [], { ...options, identity: ok({ values: [], isLastPage: true }) });
		expect(await fixture.execute()).toMatchObject({ status: "blocked" });
		expect(fixture.identityRequest).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				method: "GET",
				url: "https://code.example.com/context/rest/api/1.0/projects?limit=1",
			}),
		);
		expect(fixture.request).not.toHaveBeenCalled();
	});

	it("anchors an inline comment to the exact destination line and reviewed commit", async () => {
		const fixture = setup(
			{ ...general, path: "src/example file.ts", line: 7, commit: head },
			[
				ok({
					fromHash: oldHead,
					toHash: head,
					diffs: [
						{
							destination: { toString: "src/example file.ts" },
							hunks: [
								{
									segments: [
										{ type: "REMOVED", lines: [{ destination: 7 }] },
										{ type: "CONTEXT", lines: [{ destination: 7 }] },
									],
								},
							],
						},
					],
				}),
				ok({ id: 77 }),
			],
			options,
		);
		expect(fixture.action.preview).toContain(`"src/example file.ts":7 at commit ${head}`);
		expect(await fixture.execute()).toMatchObject({ status: "succeeded" });
		expect(fixture.request).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				method: "GET",
				url: `${base}/diff/src/example%20file.ts?diffType=COMMIT&untilId=${head}`,
			}),
		);
		expect(fixture.request).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				method: "POST",
				url: `${base}/comments`,
				body: {
					text: general.text,
					anchor: {
						path: "src/example file.ts",
						line: 7,
						lineType: "CONTEXT",
						fileType: "TO",
						diffType: "COMMIT",
						fromHash: oldHead,
						toHash: head,
					},
				},
			}),
		);
	});

	it("does not post an unverified inline anchor as a general comment", async () => {
		const fixture = setup(
			{ ...general, path: "src/example.ts", line: 7, commit: head },
			[ok({ fromHash: head, toHash: oldHead, diffs: [] })],
			options,
		);
		expect(await fixture.execute()).toMatchObject({ status: "blocked" });
		expect(fixture.request).toHaveBeenCalledTimes(1);
	});

	it("uses the selected parent for replies", async () => {
		const fixture = setup(
			{ ...pr, kind: "pr_reply", parentCommentId: "77", text: "Thanks, bob." },
			[ok({ id: 78 })],
			options,
		);
		expect(fixture.action.preview).toContain("Reply to comment 77");
		expect(await fixture.execute()).toMatchObject({ status: "succeeded" });
		expect(fixture.request).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				method: "POST",
				url: `${base}/comments`,
				body: { text: "Thanks, bob.", parent: { id: 77 } },
			}),
		);
	});

	it.each([null, "77"])("adds a BLOCKER task with parent %s", async (parentCommentId) => {
		const fixture = setup(
			{ ...pr, kind: "pr_task", parentCommentId, text: "Add the test." },
			[ok({ id: 88, severity: "BLOCKER" })],
			options,
		);
		expect(await fixture.execute()).toMatchObject({ status: "succeeded" });
		expect(fixture.request).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				method: "POST",
				url: `${base}/blocker-comments`,
				body: {
					text: "Add the test.",
					severity: "BLOCKER",
					...(parentCommentId === null ? {} : { parent: { id: 77 } }),
				},
			}),
		);
	});

	it.each(["approved", "needs_work", "unapproved"] as const)(
		"reads the fresh head before setting %s",
		async (status) => {
			const fixture = setup(
				{ ...pr, kind: "pr_review_status", status, commit: head },
				[readHead, ok({ lastReviewedCommit: head })],
				options,
			);
			expect(await fixture.execute()).toMatchObject({ status: "succeeded" });
			expect(fixture.request).toHaveBeenNthCalledWith(1, expect.objectContaining({ method: "GET", url: base }));
			expect(fixture.request).toHaveBeenNthCalledWith(
				2,
				expect.objectContaining({
					method: "PUT",
					url: `${base}/participants/alice?version=5`,
					body: { status: status.toUpperCase(), lastReviewedCommit: head },
				}),
			);
		},
	);

	it("blocks a decision if the head changed, without writing", async () => {
		const fixture = setup(
			{ ...pr, kind: "pr_review_status", status: "approved", commit: oldHead },
			[readHead],
			options,
		);
		expect(await fixture.execute()).toMatchObject({
			status: "blocked",
			message: expect.stringContaining("head moved"),
		});
		expect(fixture.request).toHaveBeenCalledTimes(1);
	});

	it("blocks a stale participant version returned by the host after the fresh read", async () => {
		const fixture = setup(
			{ ...pr, kind: "pr_review_status", status: "approved", commit: head },
			[readHead, httpError(409)],
			options,
		);
		expect(await fixture.execute()).toMatchObject({ status: "blocked" });
		expect(fixture.request).toHaveBeenCalledTimes(2);
	});

	it("resolves a thread with the latest comment version without changing task state or text", async () => {
		const fixture = setup(
			{ ...pr, kind: "pr_resolve_thread", commentId: "77" },
			[ok({ version: 3, threadResolved: false }), ok({ threadResolved: true })],
			options,
		);
		expect(await fixture.execute()).toMatchObject({ status: "succeeded" });
		expect(fixture.request).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ method: "GET", url: `${base}/comments/77` }),
		);
		expect(fixture.request).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				method: "PUT",
				url: `${base}/comments/77`,
				body: { version: 3, threadResolved: true },
			}),
		);
	});

	it("blocks a missing thread without writing", async () => {
		const fixture = setup({ ...pr, kind: "pr_resolve_thread", commentId: "77" }, [httpError(404)], options);
		expect(await fixture.execute()).toMatchObject({ status: "blocked" });
		expect(fixture.request).toHaveBeenCalledTimes(1);
	});

	it("saves a PENDING comment only after confirming the pending-review API is supported", async () => {
		const fixture = setup(general, [ok({ values: [], isLastPage: true }), ok({ id: 88, state: "PENDING" })], {
			...options,
			practice: true,
		});
		expect(fixture.executor.practiceVariant(general)).toBe("draft");
		expect(fixture.action.preview).toContain("Save a pending review comment");
		expect(await fixture.execute()).toMatchObject({
			status: "succeeded",
			message: expect.stringContaining("pending"),
		});
		expect(fixture.request).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ method: "GET", url: `${base}/review?limit=1` }),
		);
		expect(fixture.request).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				method: "POST",
				url: `${base}/comments`,
				body: { text: general.text, state: "PENDING" },
			}),
		);
	});

	it("never falls back to a public post if draft support is unavailable", async () => {
		const fixture = setup(general, [httpError(404)], { ...options, practice: true });
		expect(await fixture.execute()).toMatchObject({ status: "blocked" });
		expect(fixture.request).toHaveBeenCalledTimes(1);
	});
});
