import { expect, it } from "vitest";
import {
	activity,
	alice,
	bbComment,
	bbFallback,
	bbPull,
	bbPullPath,
	bob,
	facet,
	head,
	httpError,
	now,
	ok,
	oldHead,
	page,
	scenario,
} from "./fixtures.js";

it("reads short Bitbucket pages to the last cursor, keeping partial repository failures and positive closures separate", async () => {
	const { source, context, requests, slots } = scenario(
		"bitbucket_server",
		(url) => {
			const start = Number(url.searchParams.get("start"));
			if (url.pathname.includes("/private/")) return httpError(403);
			if (url.pathname === bbPullPath && start === 0)
				return ok({ values: [bbPull(1)], start, isLastPage: false, nextPageStart: 37 });
			if (url.pathname === bbPullPath && start === 37)
				return page([bbPull(2, { draft: true }), bbPull(7, { draft: true })], start);
			if (url.pathname === `${bbPullPath}/3`) return ok(bbPull(3, { state: "MERGED", title: "Merged widget" }));
			if (url.pathname === `${bbPullPath}/4`) return ok({ id: 4, state: "DECLINED" });
			if (url.pathname === `${bbPullPath}/5`) return httpError(404);
			if (url.pathname === `${bbPullPath}/6`) return ok({ id: 6, state: "OPEN" });
			return bbFallback(url);
		},
		{ repositories: ["widgets", "private"], openSourceKeys: [2, 3, 4, 5, 6].map((n) => `pr:host:ACME/widgets#${n}`) },
	);
	const result = await source.sync(context);
	if (!result.ok) throw new Error(result.failure.message);
	expect(result.result.complete).toBe(false);
	expect(result.result.warning).toContain("ACME/private");
	expect(result.result.warning).not.toContain("Provider content");
	expect(result.result.closedKeys).toEqual(["pr:host:ACME/widgets#3", "pr:host:ACME/widgets#4"]);
	expect(result.result.observations).toHaveLength(3);
	expect(result.result.observations[1]).toMatchObject({
		sourceKey: "pr:host:ACME/widgets#2",
		kind: "pr_tracked",
		suggestedState: "watching",
		reason: "Converted to draft",
		sourceClosed: false,
		facet: { draft: true, queues: ["tracked"], blockers: [{ kind: "draft" }] },
	});
	expect(result.result.observations[2]).toMatchObject({
		sourceKey: "pr:host:ACME/widgets#3",
		title: "Merged widget",
		sourceClosed: true,
		changeNote: "Merged",
		facet: { state: "merged", queues: ["recently_closed"] },
	});
	expect(result.result.observations[0]).toMatchObject({
		kind: "pr_review_requested",
		sourceKey: "pr:host:ACME/widgets#1",
		ownGroupKey: "pr:host:ACME/widgets#1",
		groupKeys: ["pr:host:ACME/widgets#1", "jira:ACME-42", "jira:ACME-43"],
		sourceVersion: `${head}:${now}`,
	});
	expect(requests.some((request) => request.url.includes("/pull-requests/2"))).toBe(false);
	expect(slots).toEqual(["git_host:host"]);
});

it.each([undefined, 0])("reports Bitbucket pagination incomplete for cursor %s", async (cursor) => {
	const { source, context } = scenario("bitbucket_server", (url) =>
		url.pathname === bbPullPath
			? ok({ values: [bbPull(1)], isLastPage: false, nextPageStart: cursor })
			: bbFallback(url),
	);
	const result = await source.sync(context);
	expect(result).toMatchObject({
		ok: true,
		result: {
			complete: false,
			warning: expect.stringContaining("cursor"),
			observations: [{ kind: "pr_review_requested" }],
			closedKeys: [],
		},
	});
});

it("bounds Bitbucket pages without treating the safety limit as coverage", async () => {
	const { source, context, requests } = scenario("bitbucket_server", (url) => {
		const start = Number(url.searchParams.get("start"));
		return ok({ values: [], start, isLastPage: false, nextPageStart: start + 1 });
	});
	const result = await source.sync(context);
	expect(result).toMatchObject({
		ok: true,
		result: { complete: false, warning: expect.stringContaining("safety limit") },
	});
	expect(requests).toHaveLength(30);
});

it("separates named/code owner vetoes, unrestricted approvals and approvals bound to another head", async () => {
	const named = {
		summaryMessage: "Requires named reviewer",
		detailedMessage: "bob must review and approve this pull request before it can be merged.",
	};
	const codeOwner = { summaryMessage: "Requires code owners", detailedMessage: "An owner for the path must approve." };
	const unrestricted = {
		summaryMessage: "Requires approvals",
		detailedMessage: "You still need 1 more approval before this pull request can be merged.",
	};
	const { source, context } = scenario("bitbucket_server", (url) => {
		if (url.pathname === bbPullPath)
			return page([
				bbPull(1),
				bbPull(2, {
					reviewers: [{ user: alice, status: "APPROVED", approved: true, lastReviewedCommit: oldHead }],
				}),
				bbPull(3, { reviewers: [{ user: alice, status: "APPROVED", approved: true, lastReviewedCommit: head }] }),
				bbPull(4),
				bbPull(5),
			]);
		if (url.pathname === `${bbPullPath}/1/merge`) return ok({ conflicted: false, vetoes: [named] });
		if (url.pathname === `${bbPullPath}/2/merge`)
			return ok({ conflicted: false, vetoes: [named, codeOwner, unrestricted] });
		if (url.pathname === `${bbPullPath}/4/merge`) return ok({ conflicted: false, vetoes: [codeOwner] });
		if (url.pathname === `${bbPullPath}/5/merge`) return ok({ conflicted: true, vetoes: [] });
		return bbFallback(url);
	});
	const result = await source.sync(context);
	if (!result.ok) throw new Error(result.failure.message);
	expect(result.result.complete).toBe(true);
	const [namedOnly, staleApproval, currentApproval, ownerOnly, conflicted] = result.result.observations;
	expect(namedOnly?.kind).toBe("pr_needs_verification");
	expect(facet(namedOnly).verificationNote).toContain("bob");
	expect(staleApproval?.kind).toBe("pr_review_requested");
	expect(facet(staleApproval).reviewers[0]?.status).toBe("unapproved");
	expect(currentApproval?.kind).toBe("pr_tracked");
	expect(facet(ownerOnly).verificationNote).toContain("code owner");
	expect(facet(conflicted).verificationNote).toContain("conflict without approval requirements");
});

it("rebuilds reply trees across pages, excluding acknowledgments, resolved threads and sibling replies", async () => {
	const root = bbComment(1, bob, "Root", [bbComment(2, alice), bbComment(3, bob, "Unrelated sibling response")]);
	const waiting = bbComment(4, alice);
	const replied = bbComment(7, alice, "Please verify", [
		bbComment(8, bob, "Confirmed the behavior"),
		bbComment(9, alice, "Thanks"),
	]);
	const { source, context } = scenario("bitbucket_server", (url) => {
		if (url.pathname === bbPullPath) return page([bbPull(1), bbPull(2)]);
		if (url.pathname === `${bbPullPath}/1/activities`) {
			if (url.searchParams.get("start") === "0")
				return ok({
					values: [
						activity(50, bbComment(5, bob, "Please check again"), { commentParentId: 4 }),
						activity(51, bbComment(6, alice, "Thanks"), { commentParentId: 5 }),
					],
					isLastPage: false,
					nextPageStart: 40,
				});
			return page(
				[
					activity(20, root),
					activity(21, waiting),
					activity(22, replied),
					activity(25, { id: 7 }, { commentAction: "RESOLVED" }),
				],
				40,
			);
		}
		if (url.pathname === `${bbPullPath}/2/activities`)
			return page([
				activity(11, bbComment(1, alice)),
				activity(15, bbComment(2, bob, "Here is the output"), { commentParentId: 1 }),
				activity(16, bbComment(3, alice, "Can you verify the other case?")),
				activity(17, bbComment(4, bob, "Thank you"), { commentParentId: 3 }),
				activity(18, bbComment(5, alice)),
			]);
		return bbFallback(url);
	});
	const result = await source.sync(context);
	if (!result.ok) throw new Error(result.failure.message);
	const [waitingOnly, both] = result.result.observations;
	expect(waitingOnly?.kind).toBe("pr_waiting_for_replies");
	expect(facet(waitingOnly)).toMatchObject({
		threadsAwaitingOthers: 1,
		threadsAwaitingYou: 0,
		queues: ["waiting_for_replies"],
	});
	expect(both?.kind).toBe("pr_reply_needed");
	expect(facet(both)).toMatchObject({ threadsAwaitingOthers: 1, threadsAwaitingYou: 1, queues: ["needs_my_review"] });
});

it("counts only current blocker comments and uses the head-commit legacy build fallback", async () => {
	const { source, context, requests } = scenario("bitbucket_server", (url) => {
		if (url.pathname === bbPullPath) return page([bbPull(1, { author: { user: alice } }), bbPull(2)]);
		if (url.pathname === `${bbPullPath}/1/blocker-comments`)
			return page([
				{ id: 1, state: "OPEN", author: bob, createdBy: alice },
				{ id: 2, state: "OPEN", author: bob },
				{ id: 3, state: "RESOLVED", author: alice },
			]);
		if (url.pathname === `${bbPullPath}/2/merge`)
			return ok({ conflicted: false, vetoes: [{ summaryMessage: "Unresolved tasks" }] });
		if (url.pathname.endsWith(`/${head}/builds`)) return httpError(404);
		if (url.pathname.endsWith(`/rest/build-status/1.0/commits/${head}`))
			return page([
				{ key: "correct", state: "INPROGRESS", commit: head },
				{ key: "other-commit", state: "FAILED", commit: oldHead },
			]);
		return bbFallback(url);
	});
	const result = await source.sync(context);
	if (!result.ok) throw new Error(result.failure.message);
	const [mine, uncertain] = result.result.observations;
	expect(result.result.complete).toBe(false);
	expect(mine?.kind).toBe("pr_mine");
	expect(facet(mine).blockers).toEqual([
		{ kind: "open_tasks", summary: "2 open tasks (1 you created)" },
		{ kind: "pending_checks", summary: "1 pending check on this commit" },
	]);
	expect(uncertain?.kind).toBe("pr_needs_verification");
	expect(facet(uncertain).verificationNote).toContain("returned no open blocker comments");
	expect(requests.some((request) => request.url.includes(oldHead))).toBe(false);
});

it("keeps a requested draft out of the review queue even if drafts are included", async () => {
	const { source, context } = scenario(
		"bitbucket_server",
		(url) => (url.pathname === bbPullPath ? page([bbPull(1, { draft: true })]) : bbFallback(url)),
		{ includeDrafts: true },
	);
	const result = await source.sync(context);
	if (!result.ok) throw new Error(result.failure.message);
	const item = result.result.observations[0];
	expect(item?.kind).toBe("pr_tracked");
	expect(facet(item)).toMatchObject({ draft: true, blockers: [{ kind: "draft" }], queues: ["tracked"] });
});

it("surfaces Retry-After when no repository can be read and stops further reads on that host", async () => {
	const { source, context, requests } = scenario("bitbucket_server", () => httpError(429, { "Retry-After": "20" }), {
		repositories: ["widgets", "another"],
	});
	expect(await source.sync(context)).toMatchObject({
		ok: false,
		failure: { kind: "rate_limited", retryAfterMs: 20_000 },
	});
	expect(requests).toHaveLength(1);
});
