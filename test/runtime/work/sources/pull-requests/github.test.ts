import { expect, it } from "vitest";
import {
	facet,
	ghComment,
	ghFallback,
	ghPull,
	ghPullPath,
	ghRepoPath,
	head,
	httpError,
	iso,
	metadata,
	ok,
	oldHead,
	scenario,
} from "./fixtures.js";

const link = (page: number, relation = "next") =>
	`<https://github.example.com/api/v3/repositories/42/pulls?page=${page}>; rel="${relation}"`;

it("follows GitHub Link through short pages on a fixed endpoint, and verifies previously open keys directly", async () => {
	const { source, context, requests } = scenario(
		"github",
		(url) => {
			if (url.pathname === ghPullPath && url.searchParams.get("page") === "1")
				return ok([ghPull(1)], { Link: `${link(2)}, ${link(2, "last")}` });
			if (url.pathname === ghPullPath && url.searchParams.get("page") === "2")
				return ok([ghPull(2, { draft: true }), ghPull(7, { draft: true })]);
			if (url.pathname === `${ghPullPath}/1`) return ok(ghPull(1, { additions: 22, deletions: 3 }));
			if (url.pathname === `${ghPullPath}/3`) return ok(ghPull(3, { state: "closed", merged_at: iso }));
			if (url.pathname === `${ghPullPath}/4`)
				return ok({ number: 4, state: "closed", merged: false, merged_at: null });
			if (url.pathname === `${ghPullPath}/5`) return httpError(404);
			if (url.pathname === `${ghPullPath}/6`) return ok(ghPull(6));
			if (url.pathname.endsWith("/confidential/pulls")) return httpError(403);
			return ghFallback(url);
		},
		{
			openSourceKeys: [2, 3, 4, 5, 6].map((n) => `pr:host:ACME/widgets#${n}`),
			repositories: ["widgets", "confidential"],
		},
	);
	const outcome = await source.sync(context);
	if (!outcome.ok) throw new Error(outcome.failure.message);
	expect(outcome.result.closedKeys).toEqual(["pr:host:ACME/widgets#3", "pr:host:ACME/widgets#4"]);
	expect(outcome.result).toMatchObject({
		complete: false,
		warning: expect.stringContaining("ACME/confidential"),
		observations: [
			{ kind: "pr_review_requested" },
			{
				sourceKey: "pr:host:ACME/widgets#2",
				kind: "pr_tracked",
				suggestedState: "watching",
				reason: "Converted to draft",
				facet: { draft: true, queues: ["tracked"], blockers: [{ kind: "draft" }] },
			},
			{
				sourceKey: "pr:host:ACME/widgets#3",
				sourceClosed: true,
				changeNote: "Merged",
				facet: { state: "merged", queues: ["recently_closed"] },
			},
		],
	});
	expect(facet(outcome.result.observations[0]).changedLines).toBe(25);
	expect(requests.some((req) => req.url.includes("/repositories/42"))).toBe(false);
	expect(requests.some((req) => req.url.includes("/pulls/2"))).toBe(false);
});

it.each([
	["repeated", link(1)],
	["missing", link(2, "last")],
	["other origin", '<https://other.example.com/api/v3/repositories/42/pulls?page=2>; rel="next"'],
])("marks a %s GitHub cursor incomplete without using it", async (_case, header) => {
	const { source, context, requests } = scenario("github", (url) =>
		url.pathname === ghPullPath ? ok([], { Link: header }) : ghFallback(url),
	);
	expect(await source.sync(context)).toMatchObject({
		ok: true,
		result: { observations: [], complete: false, warning: expect.stringContaining("cursor") },
	});
	expect(requests).toHaveLength(1);
});

it("does not infer the end if an earlier GitHub Link advertised more pages", async () => {
	const { source, context, requests } = scenario("github", (url) =>
		url.searchParams.get("page") === "1" ? ok([], { Link: `${link(2)}, ${link(3, "last")}` }) : ok([]),
	);
	expect(await source.sync(context)).toMatchObject({
		ok: true,
		result: { complete: false, warning: expect.stringContaining("cursor") },
	});
	expect(requests).toHaveLength(2);
});

it("requires a review of the current head and ignores historical statuses superseded by a newer status", async () => {
	const { source, context, requests } = scenario("github", (url) => {
		if (url.pathname === ghPullPath) return ok([ghPull(1, { requested_reviewers: [] }), ghPull(2)]);
		if (url.pathname === `${ghPullPath}/1`) return ok(ghPull(1, { requested_reviewers: [] }));
		if (url.pathname === `${ghPullPath}/2`) return ok(ghPull(2));
		if (url.pathname === `${ghPullPath}/1/reviews`)
			return ok([
				{ id: 1, user: { login: "alice" }, state: "APPROVED", submitted_at: iso, commit_id: oldHead },
				{ id: 2, user: { login: "alice" }, state: "COMMENTED", submitted_at: iso, commit_id: head },
			]);
		if (url.pathname === `${ghPullPath}/2/reviews`)
			return ok([{ id: 3, user: { login: "alice" }, state: "APPROVED", submitted_at: iso, commit_id: head }]);
		if (url.pathname === `${ghRepoPath}/commits/${head}/statuses`)
			return ok([
				{ id: 20, state: "success", context: "build", updated_at: iso },
				{ id: 10, state: "failure", context: "build", updated_at: iso },
			]);
		if (url.pathname === `${ghRepoPath}/commits/${head}/check-runs`)
			return ok({
				total_count: 2,
				check_runs: [
					{ id: 17, head_sha: oldHead, status: "completed", conclusion: "failure" },
					{ id: 18, head_sha: head, status: "queued", conclusion: null },
				],
			});
		if (url.pathname === "/api/graphql") return metadata("REVIEW_REQUIRED");
		return ghFallback(url);
	});
	const result = await source.sync(context);
	if (!result.ok) throw new Error(result.failure.message);
	expect(result.result.complete).toBe(false);
	const [stale, current] = result.result.observations;
	expect(stale?.kind).toBe("pr_review_requested");
	expect(facet(stale).blockers.map((item) => item.kind)).toEqual(["missing_approvals", "pending_checks"]);
	expect(current?.kind).toBe("pr_tracked");
	expect(requests.some((req) => req.url.includes(oldHead))).toBe(false);
});

it("handles GitHub inline thread resolution across pages and treats team-only requests as unverified", async () => {
	const { source, context } = scenario("github", (url, request) => {
		if (url.pathname === ghPullPath)
			return ok([ghPull(1, { requested_reviewers: [], requested_teams: [{ slug: "testers" }] })]);
		if (url.pathname === `${ghPullPath}/1`)
			return ok(ghPull(1, { requested_reviewers: [], requested_teams: [{ slug: "testers" }] }));
		if (url.pathname === `${ghPullPath}/1/comments`)
			return ok([
				ghComment(20, "alice"),
				ghComment(21, "bob", 20),
				ghComment(22, "alice"),
				ghComment(23, "bob", 22),
			]);
		if (url.pathname === `${ghRepoPath}/issues/1/comments`) return ok([ghComment(30, "alice")]);
		if (url.pathname === "/api/graphql") {
			return (request.body as { variables: { after: string | null } }).variables.after === null
				? metadata(null, [["PRRC_20", true]], { hasNextPage: true, endCursor: "synthetic" })
				: metadata(null, [["PRRC_22", false]]);
		}
		return ghFallback(url);
	});
	const result = await source.sync(context);
	if (!result.ok) throw new Error(result.failure.message);
	const [item] = result.result.observations;
	expect(result.result.complete).toBe(true);
	expect(item?.kind).toBe("pr_reply_needed");
	expect(facet(item)).toMatchObject({
		threadsAwaitingYou: 1,
		threadsAwaitingOthers: 0,
		queues: ["needs_verification"],
		verificationNote: expect.stringContaining("team was requested"),
	});
	expect(item?.messages.map((message) => message.id)).toContain("issue:30");
});

it("does not report a resolved or missing GraphQL page as actionable inline discussion", async () => {
	const { source, context } = scenario("github", (url) => {
		if (url.pathname === ghPullPath) return ok([ghPull(1)]);
		if (url.pathname === `${ghPullPath}/1`) return ok(ghPull(1));
		if (url.pathname === `${ghPullPath}/1/comments`) return ok([ghComment(2, "alice"), ghComment(3, "bob", 2)]);
		if (url.pathname === "/api/graphql") return metadata(null, [], { hasNextPage: true, endCursor: null });
		return ghFallback(url);
	});
	expect(await source.sync(context)).toMatchObject({
		ok: true,
		result: {
			complete: false,
			warning: expect.stringContaining("missing or repeated cursor"),
			observations: [{ kind: "pr_needs_verification", facet: { threadsAwaitingYou: 0 } }],
		},
	});
});

it("includes GitHub drafts without requesting review and reports the authenticated identity", async () => {
	const { source, context } = scenario(
		"github",
		(url) => {
			if (url.pathname === "/api/v3/user") return ok({ login: "bob" });
			if (url.pathname === ghPullPath) return ok([ghPull(1, { draft: true })]);
			if (url.pathname === `${ghPullPath}/1`) return ok(ghPull(1, { draft: true }));
			return ghFallback(url);
		},
		{ includeDrafts: true },
	);
	expect(await source.testConnection(context, "git_host:host")).toMatchObject({
		ok: true,
		identity: "bob",
		message: expect.stringContaining("differs"),
	});
	expect(await source.sync(context)).toMatchObject({
		ok: true,
		result: {
			complete: true,
			observations: [{ kind: "pr_tracked", facet: { draft: true, blockers: [{ kind: "draft" }] } }],
		},
	});
});

it("never reads a credential for a remote cleartext host, nor requests a host without a credential", async () => {
	const unreachable = () => {
		throw new Error("unexpected HTTP");
	};
	const insecure = scenario("github", unreachable, { baseUrl: "http://github.example.com" });
	expect(await insecure.source.sync(insecure.context)).toMatchObject({ ok: false, failure: { kind: "error" } });
	expect(insecure.slots).toEqual([]);
	const missing = scenario("github", unreachable, { missingCredential: true });
	expect(await missing.source.sync(missing.context)).toMatchObject({ ok: false, failure: { kind: "auth_required" } });
	expect(missing.requests).toEqual([]);
});
