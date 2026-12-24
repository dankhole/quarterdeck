import { expect, it } from "vitest";
import { createWorkReviewPolicy } from "../../../../../src/core/api/work-review-policy.js";
import type { WorkSourceContext, WorkSourceSyncResult } from "../../../../../src/work/types.js";
import {
	activity,
	alice,
	bbComment,
	bbFallback,
	bbPull,
	bbPullPath,
	bob,
	facet,
	ghFallback,
	ghPull,
	ghPullPath,
	head,
	httpError,
	ok,
	oldHead,
	page,
	type Route,
	scenario,
} from "./fixtures.js";

const unrestricted = {
	summaryMessage: "Requires approvals",
	detailedMessage: "You still need 1 more approval before this pull request can be merged.",
};
const named = (user: string) => ({
	summaryMessage: "Requires named reviewer",
	detailedMessage: `@${user} must review and approve this pull request before it can be merged.`,
});
const owners = {
	summaryMessage: "Requires Code Owners approval",
	detailedMessage: "An owner for the path must approve.",
};
const merge = (...vetoes: unknown[]) => ok({ conflicted: false, vetoes });
const approval = (commit?: string, user = alice) => ({
	user,
	status: "APPROVED",
	approved: true,
	lastReviewedCommit: commit,
});

function policyScenario(route: Route, options?: Parameters<typeof scenario>[2]) {
	const { context, requests, source } = scenario("bitbucket_server", route, options);
	const policy = createWorkReviewPolicy("host");
	context.profile.watch.pullRequests.reviewPolicies = [policy];
	return {
		context,
		policy,
		requests,
		async scan(input: WorkSourceContext = context): Promise<WorkSourceSyncResult> {
			const result = await source.sync(input);
			if (!result.ok) throw new Error(result.failure.message);
			return result.result;
		},
	};
}

it.each(["eligible", "assigned"] as const)("uses safe independent approval evidence in %s mode", async (mode) => {
	const prWithoutAssignment = bbPull(1, { reviewers: [] });
	const { policy, scan } = policyScenario((url) => {
		if (url.pathname === bbPullPath)
			return page([prWithoutAssignment, bbPull(2), bbPull(3), bbPull(4), bbPull(5), bbPull(6)]);
		if (url.pathname.endsWith("/1/merge")) return merge(unrestricted);
		if (url.pathname.endsWith("/2/merge")) return merge(named("bob"));
		if (url.pathname.endsWith("/3/merge")) return merge(owners);
		if (url.pathname.endsWith("/4/merge")) return merge(owners, named("bob"), unrestricted);
		if (url.pathname.endsWith("/5/merge")) return merge(owners, named("ALICE"));
		if (url.pathname.endsWith("/6/merge"))
			return merge(owners, { ...unrestricted, detailedMessage: "You still need 0 more approvals." });
		return bbFallback(url);
	});
	policy.mode = mode;
	const result = await scan();
	const [unassigned, other, unknown, independent, self, notPositive] = result.observations;
	expect(facet(unassigned).queues).toEqual([mode === "eligible" ? "needs_my_review" : "tracked"]);
	expect(facet(other)).toMatchObject({
		queues: ["needs_verification"],
		verificationNote: expect.stringContaining("bob"),
	});
	expect(facet(unknown).queues).toEqual(["needs_verification"]);
	expect(facet(independent).queues).toEqual(["needs_my_review"]);
	expect(facet(self).queues).toEqual(["needs_my_review"]);
	expect(facet(notPositive).queues).toEqual(["needs_verification"]);
	expect(result.prCoverage).toEqual({ checked: 1, total: 1, open: 6 });
});

it("separates current, stale and unverified self approvals without inventing approval eligibility", async () => {
	const { requests, scan } = policyScenario((url) => {
		if (url.pathname === bbPullPath)
			return page([
				bbPull(1, { reviewers: [approval(head.toUpperCase())] }),
				bbPull(2, { reviewers: [approval(oldHead)] }),
				bbPull(3, { reviewers: [approval()] }),
				bbPull(4, { reviewers: [approval("unknown")] }),
			]);
		if (url.pathname.endsWith("/merge")) return merge(unrestricted);
		return bbFallback(url);
	});
	const [current, stale, unknown, malformed] = (await scan()).observations;
	expect(facet(current)).toMatchObject({
		queues: ["excluded"],
		exclusionReason: expect.stringContaining("current commit"),
	});
	expect(requests.some((request) => request.url.includes("/pull-requests/1/"))).toBe(false);
	expect(facet(stale)).toMatchObject({ queues: ["needs_my_review"], reviewers: [{ status: "unapproved" }] });
	for (const observation of [unknown, malformed])
		expect(facet(observation)).toMatchObject({
			queues: ["needs_verification"],
			verificationNote: expect.stringContaining("which commit"),
			reviewers: [{ status: "unapproved" }],
		});
});

it("excludes the configured drafts even when generic drafts are included; own blockers survive exclusion", async () => {
	const { scan, requests } = policyScenario(
		(url) => {
			if (url.pathname === bbPullPath)
				return page([
					bbPull(1, { draft: true }),
					bbPull(2, { author: { user: alice } }),
					bbPull(3, { title: "DNM widget prototype" }),
				]);
			if (url.pathname.endsWith("/2/merge")) return ok({ conflicted: true, vetoes: [] });
			if (url.pathname.endsWith("/2/activities"))
				return page([activity(9, bbComment(10, alice, "Is this fixed?", [bbComment(11, bob, "Yes")]))]);
			return bbFallback(url);
		},
		{ includeDrafts: true },
	);
	const [draft, mine, dnm] = (await scan()).observations;
	expect(facet(draft)).toMatchObject({ queues: ["excluded"], exclusionReason: "Draft pull request." });
	expect(draft?.suggestedState).toBe("watching");
	expect(mine).toMatchObject({ kind: "pr_mine", suggestedState: "needs_you" });
	expect(facet(mine)).toMatchObject({
		queues: ["mine", "excluded"],
		blockers: [{ kind: "conflicts" }],
		commentedByMe: true,
		threadsAwaitingYou: 0,
		threadsAwaitingOthers: 0,
	});
	expect(facet(dnm)).toMatchObject({ queues: ["excluded"], exclusionReason: expect.stringContaining("do not merge") });
	expect(requests.every((request) => !/\/pull-requests\/(?:1|3)\//.test(request.url))).toBe(true);
});

it("includes eligible drafts, own and approved PRs only when opted in, without implying another approval is possible", async () => {
	const { policy, scan } = policyScenario((url) => {
		if (url.pathname === bbPullPath)
			return page([
				bbPull(1, { draft: true }),
				bbPull(2, { author: { user: alice } }),
				bbPull(3, { reviewers: [approval(head)] }),
				bbPull(4, { title: "Do not merge this example", reviewers: [] }),
			]);
		if (url.pathname.endsWith("/merge")) return merge(unrestricted);
		return bbFallback(url);
	});
	Object.assign(policy, { excludeOwn: false, excludeDrafts: false, excludeApproved: false, excludeDoNotMerge: false });
	const eligible = await scan();
	for (const observation of eligible.observations.slice(0, 3)) {
		expect(facet(observation).queues).toContain("needs_my_review");
		expect(observation?.reason).not.toContain("Your approval could help");
	}
	expect(facet(eligible.observations[3]).queues).toEqual(["needs_my_review"]);
	policy.mode = "assigned";
	const assigned = await scan();
	for (const observation of assigned.observations) expect(facet(observation).queues).not.toContain("needs_my_review");
});

it("uses ASCII-letter word boundaries and plurals, literal matching, and per-term repository exceptions", async () => {
	const { policy, scan } = policyScenario((url) => {
		if (url.pathname === bbPullPath)
			return page([
				bbPull(1, { title: "Improve rail2" }),
				bbPull(2, { title: "Improve railroad" }),
				bbPull(3, { title: "Improve topic_RAILS_v2" }),
				bbPull(4, { title: "Improve api+v3" }),
				bbPull(5, { title: "Improve apiav3" }),
				bbPull(6, { title: "cube policy survives the repo term exception" }),
				bbPull(7, { description: "This mentions RAILS but may be unrelated." }),
			]);
		if (url.pathname.endsWith("/merge")) return merge(unrestricted);
		return bbFallback(url);
	});
	policy.terms = [
		{ term: "rail", match: "word", exceptRepositories: [] },
		{ term: "api+v3", match: "word", exceptRepositories: [] },
		{ term: "widgets", match: "substring", exceptRepositories: ["acme/WIDGETS"] },
		{ term: "cub", match: "substring", exceptRepositories: [] },
	];
	const result = await scan();
	expect(result.observations.map((observation) => facet(observation).queues)).toEqual([
		["excluded"],
		["needs_my_review"],
		["excluded"],
		["excluded"],
		["needs_my_review"],
		["excluded"],
		["needs_verification"],
	]);
	expect(facet(result.observations[6]).verificationNote).toContain("description");
});

it("classifies satisfied requirements before deployment or description checks; respects an explicit include", async () => {
	const { policy, scan, requests } = policyScenario((url) => {
		if (url.pathname === bbPullPath) return page([bbPull(1, { description: "Mentions restricted work." })]);
		return bbFallback(url);
	});
	policy.terms = [{ term: "restricted", match: "word", exceptRepositories: [] }];
	policy.deploymentRepositories = [{ repository: "ACME/widgets", paths: [] }];
	const initial = (await scan()).observations[0];
	expect(facet(initial)).toMatchObject({
		queues: ["excluded"],
		exclusionReason: expect.stringContaining("satisfied"),
	});
	expect(requests).toHaveLength(2);
	policy.excludeSatisfied = false;
	const proofNeeded = (await scan()).observations[0];
	expect(facet(proofNeeded).verificationNote).toContain("author");
	policy.deploymentRepositories = [];
	const bodyOnly = (await scan()).observations[0];
	expect(facet(bodyOnly).verificationNote).toContain("description");
	expect(bodyOnly?.attentionVersion).not.toBe(proofNeeded?.attentionVersion);
	policy.terms = [];
	const restored = (await scan()).observations[0];
	expect(facet(restored).queues).toEqual(["needs_my_review"]);
	expect(restored?.reason).toContain("No required approvals are missing");
	expect(restored?.sourceVersion).toBe(initial?.sourceVersion);
	expect(restored?.attentionVersion).not.toBe(initial?.attentionVersion);
});

it("prioritizes verification over replies and keeps actionable mixed discussions out of waiting", async () => {
	const { policy, scan } = policyScenario((url) => {
		if (url.pathname === bbPullPath)
			return page([bbPull(1), bbPull(2), bbPull(3, { description: "May mention restricted work" })]);
		if (url.pathname.endsWith("/merge")) return merge(unrestricted);
		if (url.pathname.endsWith("/activities"))
			return page([
				activity(1, bbComment(1, alice)),
				...(url.pathname.endsWith("/1/activities")
					? []
					: [activity(2, bbComment(2, alice, "Verify", [bbComment(3, bob, "Thanks")]))]),
			]);
		return bbFallback(url);
	});
	policy.terms = [{ term: "restricted", match: "word", exceptRepositories: [] }];
	const [waiting, mixed, ambiguous] = (await scan()).observations;
	expect(waiting?.kind).toBe("pr_waiting_for_replies");
	expect(facet(waiting)).toMatchObject({ queues: ["waiting_for_replies"], commentedByMe: true });
	expect(mixed?.kind).toBe("pr_reply_needed");
	expect(facet(mixed)).toMatchObject({ threadsAwaitingYou: 1, threadsAwaitingOthers: 1, queues: ["needs_my_review"] });
	expect(ambiguous?.kind).toBe("pr_needs_verification");
	expect(facet(ambiguous).queues).toEqual(["needs_verification"]);
});

it("does not interpret missing or malformed requirements as satisfied, and reports partial coverage", async () => {
	const { scan } = policyScenario((url) => {
		if (url.pathname === bbPullPath) return page(Array.from({ length: 8 }, (_, index) => bbPull(index + 1)));
		if (url.pathname.endsWith("/1/merge")) return httpError(500);
		if (url.pathname.endsWith("/2/merge")) return ok({ conflicted: false });
		if (url.pathname.endsWith("/3/merge")) return ok({ vetoes: [] });
		if (url.pathname.endsWith("/4/merge")) return merge({});
		if (url.pathname.endsWith("/5/merge"))
			return ok({ conflicted: true, vetoes: [{ summaryMessage: "Open tasks" }] });
		if (url.pathname.endsWith("/6/merge")) return ok({ conflicted: false, canMerge: false, vetoes: [] });
		if (url.pathname.endsWith("/7/merge")) return ok({ conflicted: false, canMerge: "true", vetoes: [] });
		if (url.pathname.endsWith("/8/merge")) return ok({ conflicted: true, canMerge: null, vetoes: [unrestricted] });
		return bbFallback(url);
	});
	const result = await scan();
	expect(result.observations.map((observation) => facet(observation).queues)).toEqual(
		Array(8).fill(["needs_verification"]),
	);
	expect(result.complete).toBe(false);
	expect(result.prCoverage).toEqual({ checked: 0, total: 1, open: 8 });
});

it("does not treat an unconfigured conflict with missing vetoes as actionable when including satisfied PRs", async () => {
	const { policy, scan, requests } = policyScenario((url) => {
		if (url.pathname === bbPullPath) return page([bbPull(1)]);
		if (url.pathname.endsWith("/merge")) return ok({ conflicted: true, canMerge: false, vetoes: [] });
		return bbFallback(url);
	});
	policy.excludeSatisfied = false;
	policy.trustCodeOwnersFallback = true;
	policy.codeOwnersRepositories = ["acme/widgets"];
	for (const repositories of [[], policy.codeOwnersRepositories]) {
		policy.codeOwnersRepositories = repositories;
		const result = await scan();
		expect(facet(result.observations[0])).toMatchObject({
			queues: ["needs_verification"],
			verificationNote: expect.stringContaining("conflict without approval requirements"),
		});
	}
	expect(requests.some((request) => /\/(?:changes|raw\/CODEOWNERS)\b/.test(request.url))).toBe(false);
});

it("runs conflict fallback only after valid merge and discussion and requires explicit trust for verified owner counts", async () => {
	const cad = { name: "cad", displayName: "Cad" };
	const bot = { name: "owner-bot", displayName: "Owner Bot" };
	let ownerCommit: string | undefined = head;
	let badDiscussion = false;
	let canReadMerge = true;
	let vetoes: unknown[] = [];
	const { scan, policy, requests } = policyScenario((url) => {
		if (url.pathname === bbPullPath)
			return page([
				bbPull(1, {
					reviewers: [approval(head, cad), approval(ownerCommit, bob)],
					description: "Mentions restricted work",
				}),
			]);
		if (url.pathname.endsWith("/merge")) return canReadMerge ? ok({ conflicted: true, vetoes }) : httpError(500);
		if (url.pathname.endsWith("/activities"))
			return badDiscussion
				? page([activity(1, bbComment(1, alice), { commentParentId: 5 })])
				: page([
						activity(
							2,
							bbComment(
								2,
								bot,
								"Code owners added as reviewers:\n* Cad is owner for `*` as member of widgets-team\n* Bob is owner for `*` as member of widgets-team",
							),
						),
					]);
		if (url.pathname.endsWith("/changes")) return page([{ type: "MODIFY", path: { toString: "app/widgets.ts" } }]);
		if (url.pathname.endsWith("/raw/CODEOWNERS")) {
			expect(url.searchParams.get("at")).toBe("refs/heads/main");
			return ok('* @@"widgets-team"\nOverallCheck(2)');
		}
		return bbFallback(url);
	});
	policy.codeOwnersBot = "owner-bot";
	policy.codeOwnersRepositories = ["acme/WIDGETS"];
	for (const trusted of [undefined, false]) {
		if (trusted === undefined) delete policy.trustCodeOwnersFallback;
		else policy.trustCodeOwnersFallback = trusted;
		for (const [commit, detail] of [
			[head, "The Code Owners approval minimum is met."],
			[oldHead, "More Code Owners approvals are needed."],
		] as const) {
			ownerCommit = commit;
			const result = await scan();
			const pr = facet(result.observations[0]);
			expect(pr.queues).toEqual(["needs_verification"]);
			expect(pr.verificationNote).toContain(detail);
			expect(pr.verificationNote).toContain(
				"other approval rules and whether your approval could help are unverified",
			);
		}
	}
	policy.trustCodeOwnersFallback = true;
	ownerCommit = head;
	policy.terms = [{ term: "restricted", match: "word", exceptRepositories: [] }];
	const satisfied = (await scan()).observations[0];
	expect(facet(satisfied)).toMatchObject({
		queues: ["excluded"],
		exclusionReason: expect.stringContaining("verified Code Owners"),
	});
	policy.terms = [];
	policy.excludeSatisfied = false;
	const included = (await scan()).observations[0];
	expect(facet(included).queues).toEqual(["needs_my_review"]);
	expect(included?.reason).toContain("No required approvals are missing");
	policy.excludeSatisfied = true;
	ownerCommit = oldHead;
	const stale = (await scan()).observations[0];
	expect(facet(stale).queues).toEqual(["needs_my_review"]);
	expect(stale?.reason).toBe("Code Owner approvals are still needed.");
	ownerCommit = undefined;
	const uncertain = (await scan()).observations[0];
	expect(facet(uncertain)).toMatchObject({
		queues: ["needs_verification"],
		verificationNote: expect.stringContaining("on the current commit"),
	});
	const proofRead = () => requests.some((request) => /\/(?:changes|raw\/CODEOWNERS)\b/.test(request.url));
	expect(proofRead()).toBe(true);
	requests.length = 0;
	badDiscussion = true;
	const missingDiscussion = await scan();
	expect(facet(missingDiscussion.observations[0]).verificationNote).toContain("discussion");
	expect(missingDiscussion.complete).toBe(false);
	expect(proofRead()).toBe(false);
	requests.length = 0;
	badDiscussion = false;
	canReadMerge = false;
	const missingMerge = await scan();
	expect(facet(missingMerge.observations[0]).verificationNote).toContain("merge requirements");
	expect(proofRead()).toBe(false);
	requests.length = 0;
	canReadMerge = true;
	vetoes = [unrestricted];
	const explicit = await scan();
	expect(facet(explicit.observations[0]).queues).toEqual(["needs_my_review"]);
	expect(proofRead()).toBe(false);
});

it("preserves case-variant item keys, observes known drafts on partial lists, and confirms closure separately", async () => {
	const keys = ["pr:host:acme/Widgets#1", "pr:host:acme/Widgets#2", "pr:host:acme/Widgets#3"];
	const { scan } = policyScenario(
		(url) => {
			if (url.pathname === bbPullPath) return ok({ values: [bbPull(1)], isLastPage: false });
			if (url.pathname.endsWith("/pull-requests/2")) return ok(bbPull(2, { draft: true }));
			if (url.pathname.endsWith("/pull-requests/3")) return ok(bbPull(3, { state: "MERGED" }));
			return bbFallback(url);
		},
		{ openSourceKeys: keys },
	);
	const result = await scan();
	expect(result.observations.map((entry) => entry.sourceKey)).toEqual(keys);
	expect(result.observations.map((entry) => facet(entry).queues)).toEqual([
		["excluded"],
		["excluded"],
		["recently_closed"],
	]);
	expect(result.closedKeys).toEqual([keys[2]]);
	expect(result.prCoverage).toEqual({ checked: 0, total: 1, open: 2 });
});

it.each([{ truncated: true }, { isTruncated: true }, { size: 17 }])(
	"rejects invalid policy list, activity and blocker-comment pages with metadata %o",
	async (metadata) => {
		const { scan, requests } = policyScenario((url) => {
			if (url.pathname === bbPullPath) {
				const start = Number(url.searchParams.get("start"));
				if (start === 0) return ok({ values: [bbPull(1), bbPull(2)], start, isLastPage: false, nextPageStart: 19 });
				return ok({ values: [bbPull(3)], start, isLastPage: true, ...metadata });
			}
			if (url.pathname.endsWith("/merge")) return merge(unrestricted);
			if (url.pathname.endsWith("/1/activities"))
				return ok({ values: [activity(1, bbComment(1, alice))], isLastPage: true, ...metadata });
			if (url.pathname.endsWith("/2/blocker-comments"))
				return ok({ values: [{ id: 1, state: "OPEN", author: alice }], isLastPage: true, ...metadata });
			return bbFallback(url);
		});
		const result = await scan();
		expect(result.complete).toBe(false);
		expect(result.prCoverage).toEqual({ checked: 0, total: 1, open: 2 });
		expect(result.warning).toContain("invalid collection page");
		const [discussion, tasks] = result.observations.map(facet);
		expect(discussion).toMatchObject({
			queues: ["needs_verification"],
			verificationNote: expect.stringContaining("discussion"),
		});
		expect(discussion?.commentedByMe).toBeUndefined();
		expect(tasks).toMatchObject({
			queues: ["needs_verification"],
			verificationNote: expect.stringContaining("open tasks"),
		});
		expect(tasks?.blockers).not.toContainEqual(expect.objectContaining({ kind: "open_tasks" }));
		expect(requests.some((request) => request.url.includes("/pull-requests/3/"))).toBe(false);
	},
);

it("reports a previously seen PR confirmed open without usable details as incomplete, not closed", async () => {
	const { scan } = policyScenario(
		(url) => {
			if (url.pathname === bbPullPath) return page([]);
			if (url.pathname === `${bbPullPath}/1`) return ok({ id: 1, state: "OPEN" });
			return bbFallback(url);
		},
		{ openSourceKeys: ["pr:host:ACME/widgets#1"] },
	);
	const result = await scan();
	expect(result).toMatchObject({
		complete: false,
		warning: expect.stringContaining("could not verify the details"),
		prCoverage: { checked: 0, total: 1, open: 1 },
		closedKeys: [],
		observations: [],
	});
});

it("does not apply strict paging or merge checks in legacy Bitbucket mode", async () => {
	const { source, context } = scenario("bitbucket_server", (url) => {
		if (url.pathname === bbPullPath) return ok({ values: [bbPull(1), bbPull(2)], isLastPage: true, size: 3 });
		if (url.pathname.endsWith("/1/merge")) return ok({ conflicted: false, canMerge: false, vetoes: [] });
		if (url.pathname.endsWith("/2/merge")) return ok({ conflicted: false, canMerge: "true", vetoes: [] });
		if (url.pathname.endsWith("/activities")) return ok({ values: [], isLastPage: true, truncated: true });
		if (url.pathname.endsWith("/blocker-comments")) return ok({ values: [], isLastPage: true, isTruncated: true });
		return bbFallback(url);
	});
	const result = await source.sync(context);
	if (!result.ok) throw new Error(result.failure.message);
	expect(result.result.complete).toBe(true);
	expect(result.result.observations.map((observation) => facet(observation).queues)).toEqual([
		["needs_my_review"],
		["needs_my_review"],
	]);
});

it("does not apply a policy to a different Bitbucket host or to GitHub", async () => {
	const { context, scan } = policyScenario((url) => {
		if (url.pathname === bbPullPath) return page([bbPull(1)]);
		return bbFallback(url);
	});
	context.profile.connections.gitHosts.push({
		id: "other",
		provider: "bitbucket_server",
		baseUrl: "https://other.example.com/scm",
		username: "alice",
	});
	context.profile.watch.pullRequests.repositories.push({
		hostId: "other",
		namespace: "ACME",
		repo: "widgets",
		projectId: null,
		autoReview: false,
	});
	const [withPolicy, withoutPolicy] = (await scan()).observations;
	expect(facet(withPolicy).queues).toEqual(["excluded"]);
	expect(facet(withoutPolicy).queues).toEqual(["needs_my_review"]);

	const github = scenario("github", (url) => {
		if (url.pathname === ghPullPath) return ok([ghPull(1)]);
		if (url.pathname === `${ghPullPath}/1`) return ok(ghPull(1));
		return ghFallback(url);
	});
	github.context.profile.watch.pullRequests.reviewPolicies = [createWorkReviewPolicy("host")];
	const result = await github.source.sync(github.context);
	if (!result.ok) throw new Error(result.failure.message);
	expect(facet(result.result.observations[0]).queues).toEqual(["needs_my_review"]);
});
