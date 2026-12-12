import { expect, it } from "vitest";
import {
	activity,
	alice,
	bbComment,
	bbFallback,
	bbPull,
	bbPullPath,
	bob,
	ghFallback,
	ghPull,
	ghPullPath,
	head,
	iso,
	now,
	ok,
	oldHead,
	page,
	scenario,
} from "./fixtures.js";

it("versions review requests, your review, head, blockers and actionable replies but not generic activity or check timestamps", async () => {
	let timestamp = now;
	let status = "SUCCESSFUL";
	let sha = head;
	let review: string | null = "UNAPPROVED";
	let replyId = 10;
	const { source, context } = scenario("bitbucket_server", (url) => {
		if (url.pathname === bbPullPath)
			return page([
				bbPull(1, {
					fromRef: { latestCommit: sha, displayId: "feature/ACME-42" },
					reviewers: review ? [{ user: alice, status: review, lastReviewedCommit: sha }] : [],
				}),
			]);
		if (url.pathname.endsWith("/builds"))
			return page([{ key: "build", state: status, commit: sha, dateAdded: timestamp }]);
		if (url.pathname === `${bbPullPath}/1/activities`)
			return page([
				{ id: 101, action: "UPDATED", createdDate: timestamp },
				activity(1, bbComment(1, alice, "Please check")),
				activity(2, bbComment(replyId, bob, "Results attached"), { commentParentId: 1 }),
				activity(3, bbComment(20, bob, "Unrelated thread")),
			]);
		return bbFallback(url);
	});
	const scan = async () => {
		const result = await source.sync(context);
		if (!result.ok) throw new Error(result.failure.message);
		const observation = result.result.observations[0];
		if (!observation?.attentionVersion) throw new Error("Missing attention version");
		return observation;
	};
	const initial = await scan();
	timestamp += 200_000;
	const bystander = await scan();
	expect(bystander.sourceVersion).not.toBe(initial.sourceVersion);
	expect(bystander.attentionVersion).toBe(initial.attentionVersion);
	status = "FAILED";
	const blocker = await scan();
	expect(blocker.attentionVersion).not.toBe(bystander.attentionVersion);
	timestamp += 200_000;
	expect((await scan()).attentionVersion).toBe(blocker.attentionVersion);
	replyId = 11;
	const anotherReply = await scan();
	expect(anotherReply.attentionVersion).not.toBe(blocker.attentionVersion);
	review = "NEEDS_WORK";
	const changesRequested = await scan();
	expect(changesRequested.attentionVersion).not.toBe(anotherReply.attentionVersion);
	review = "APPROVED";
	const approved = await scan();
	expect(approved.attentionVersion).not.toBe(changesRequested.attentionVersion);
	review = null;
	const noReview = await scan();
	expect(noReview.attentionVersion).not.toBe(approved.attentionVersion);
	sha = oldHead;
	expect((await scan()).attentionVersion).not.toBe(noReview.attentionVersion);
});

it("versions a GitHub re-request separately from an unchanged approval", async () => {
	let requested = false;
	const { source, context } = scenario("github", (url) => {
		const pr = ghPull(1, { requested_reviewers: requested ? [{ login: "alice" }] : [] });
		if (url.pathname === ghPullPath) return ok([pr]);
		if (url.pathname === `${ghPullPath}/1`) return ok(pr);
		if (url.pathname === `${ghPullPath}/1/reviews`)
			return ok([{ id: 1, user: { login: "alice" }, state: "APPROVED", commit_id: head, submitted_at: iso }]);
		return ghFallback(url);
	});
	const initial = await source.sync(context);
	requested = true;
	const next = await source.sync(context);
	if (!initial.ok || !next.ok) throw new Error("GitHub sync failed");
	const before = initial.result.observations[0];
	const after = next.result.observations[0];
	expect(after?.sourceVersion).toBe(before?.sourceVersion);
	expect(after?.attentionVersion).not.toBe(before?.attentionVersion);
});
