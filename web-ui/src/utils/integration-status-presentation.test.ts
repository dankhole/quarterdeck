// @vitest-environment node
import {
	type RuntimeChecksSummary,
	type RuntimePullRequestState,
	type RuntimePullRequestStatusData,
	type RuntimePullRequestStatusEntry,
	type RuntimeReviewState,
	runtimeIntegrationFetchOutcomeSchema,
} from "@runtime-contract";
import { describe, expect, it } from "vitest";
import {
	describeLocalCheckDivergence,
	formatLastChecked,
	integrationOutcomeLabels,
	presentJiraIssue,
	presentPullRequest,
} from "./integration-status-presentation";

const now = 1_000_000;
const data: RuntimePullRequestStatusData = {
	state: "open",
	number: 142,
	title: "Read settings",
	url: "https://github.com/org/repo/pull/142",
	headCommitSha: "head",
	headBranch: null,
	baseBranch: null,
	review: "review_required",
	checks: {
		summary: "passed",
		commitSha: "head",
		items: [{ name: "Build", state: "passed", url: null }],
		truncated: false,
	},
};
const entry: RuntimePullRequestStatusEntry = {
	taskId: "task",
	linkId: "pr",
	lastSuccess: { data, fetchedAt: now },
	lastAttempt: { at: now, outcome: "ok", message: null },
	stale: false,
	refreshing: false,
	tracked: true,
};
const present = (patch: Partial<RuntimePullRequestStatusData>, includeCheckItems = false) =>
	presentPullRequest(
		{
			entry: { ...entry, lastSuccess: { data: { ...data, ...patch }, fetchedAt: now } },
			linkId: "pr",
			now,
		},
		{ includeCheckItems },
	);

describe("integration status presentation", () => {
	it.each<[RuntimePullRequestState, string]>([
		["open", "Open"],
		["draft", "Draft"],
		["closed", "Closed"],
		["merged", "Merged"],
	])("labels PR state %s directly", (state, label) => {
		expect(present({ state }).state).toBe(label);
	});
	it.each<[RuntimeChecksSummary, string]>([
		["none", "No checks reported"],
		["unavailable", "Checks unavailable"],
		["pending", "Checks pending"],
		["failed", "Checks failed"],
		["passed", "Checks passed"],
	])("does not conflate %s checks with success", (summary, label) => {
		const item = {
			name: "Build",
			state: summary === "failed" || summary === "pending" ? summary : ("passed" as const),
			url: null,
		};
		const checked = present({
			checks: { ...data.checks, summary, items: summary === "none" || summary === "unavailable" ? [] : [item] },
		});
		expect(checked.checks).toBe(label);
		expect(checked.review).toBe("Review required");
	});
	it.each<[RuntimeReviewState, string]>([
		["none", "No review decision reported"],
		["approved", "Approved"],
		["changes_requested", "Changes requested"],
		["review_required", "Review required"],
		["unavailable", "Review unavailable"],
	])("reports review %s as the host reported it", (review, label) => {
		expect(present({ review }).review).toBe(label);
	});
	it.each(runtimeIntegrationFetchOutcomeSchema.options.filter((outcome) => outcome !== "ok"))(
		"does not show inherited success after %s",
		(outcome) => {
			const result = presentPullRequest({
				entry: {
					...entry,
					lastSuccess: {
						data: {
							...data,
							state: "merged",
							review: "approved",
							reviewers: { approved: 1, changesRequested: 0, pending: 0 },
						},
						fetchedAt: now - 80_000,
					},
					lastAttempt: { at: now - 60_001, outcome, message: null },
				},
				linkId: "pr",
				now,
			});
			expect(result).toMatchObject({
				state: null,
				checks: null,
				review: null,
				reviewerCounts: null,
				checkItems: [],
				problem: integrationOutcomeLabels[outcome],
				stale: true,
				lastChecked: "Last checked 1 minute ago",
			});
		},
	);
	it("distinguishes a certificate error from an unreachable host", () => {
		const result = (outcome: "certificate_error" | "unreachable") =>
			presentPullRequest({
				entry: { ...entry, lastSuccess: null, lastAttempt: { at: now, outcome, message: null } },
				linkId: "pr",
				now,
			});
		expect(result("certificate_error").problem).toBe("Certificate not trusted — check VPN or corporate certificates");
		expect(result("unreachable").problem).toBe("Unavailable");
	});
	it.each([
		["credential_store_unavailable", "Couldn't read the system keychain (it may be locked)"],
		["busy", "Quarterdeck is already checking this host — try again in a moment"],
	] as const)("shows a distinct reason for %s", (outcome, label) => {
		const observed = presentPullRequest({
			entry: { ...entry, lastSuccess: null, lastAttempt: { at: now, outcome, message: null } },
			linkId: "pr",
			now,
		});
		expect(observed.problem).toBe(label);
	});
	it("shows optional reviewer counts without inferring the review decision from them", () => {
		expect(present({}).reviewerCounts).toBeNull();
		expect(present({ reviewers: null }).reviewerCounts).toBeNull();
		expect(present({ reviewers: { approved: 0, changesRequested: 0, pending: 0 } }).reviewerCounts).toBe(
			"No reviewers reported",
		);
		const result = present({
			review: "review_required",
			reviewers: { approved: 1, changesRequested: 1, pending: 1 },
		});
		expect(result).toMatchObject({
			review: "Review required",
			reviewerCounts: "1 of 3 approved · 1 requested changes · 1 pending",
		});
		expect(result.summary).toContain("Review required");
		expect(result.summary.join(" ")).not.toContain("approved");
	});
	it("treats missing, link-only, and mismatched link entries as having no status", () => {
		for (const current of [
			undefined,
			{ ...entry, tracked: false },
			{ ...entry, linkId: "old" },
			{ ...entry, lastAttempt: null, lastSuccess: null },
		]) {
			const result = presentPullRequest({ entry: current, linkId: "pr", now });
			expect(result.lastChecked ?? null).toBeNull();
			expect(result).toMatchObject({
				state: null,
				checks: null,
				review: null,
				stale: false,
			});
		}
	});
	it("marks old or transport-failed data stale and keeps the last reported blocker", () => {
		const lastSuccess = { data: { ...data, review: "changes_requested" as const }, fetchedAt: now - 121_000 };
		const result = presentPullRequest({
			entry: { ...entry, lastSuccess, lastAttempt: null },
			linkId: "pr",
			now,
			transportFailed: true,
		});
		expect(result).toMatchObject({
			problem: "Unavailable",
			stale: true,
			review: "Changes requested",
			lastChecked: "Last checked 2 minutes ago",
		});
		expect(presentPullRequest({ entry: { ...entry, lastSuccess }, linkId: "pr", now }).stale).toBe(true);
	});
	it("keeps deferred new-head checks unavailable on the next poll and during retry", () => {
		const observed = {
			...data,
			headCommitSha: "new-head",
			checks: { summary: "unavailable" as const, commitSha: "new-head", items: [], truncated: false },
		};
		for (const refreshing of [false, true]) {
			const result = presentPullRequest(
				{
					entry: {
						...entry,
						lastSuccess: { data: observed, fetchedAt: now },
						lastAttempt: null,
						stale: true,
						refreshing,
					},
					linkId: "pr",
					now,
				},
				{ includeCheckItems: true, local: { changedFiles: 1, headCommit: "head" } },
			);
			expect(result).toMatchObject({ stale: true, checks: "Checks unavailable", checkItems: [], divergence: null });
			expect(result.summary).not.toContain("Checks passed");
		}
	});
	it("rejects checks from a different commit, empty passes or mixed-state passes", () => {
		for (const checks of [
			{ ...data.checks, commitSha: "old-head" },
			{ ...data.checks, items: [] },
			{ ...data.checks, items: [{ name: "Build", state: "pending" as const, url: null }] },
		])
			expect(present({ checks })).toMatchObject({ checks: "Checks unavailable", checkItems: [] });
	});
	it("shows failing checks first while preserving order within each group", () => {
		const result = present(
			{
				checks: {
					...data.checks,
					summary: "failed",
					items: [
						{ name: "lint", state: "passed", url: null },
						{ name: "test", state: "failed", url: null },
						{ name: "build", state: "pending", url: null },
						{ name: "typecheck", state: "failed", url: null },
					],
					truncated: true,
				},
			},
			true,
		);
		expect(present({}).checkItems).toEqual([]);
		expect(result.checkItems.map(({ name }) => name)).toEqual(["test", "typecheck", "lint", "build"]);
		expect(result.checksTruncated).toBe(true);
	});
	it("reports only known local differences and uses PR head if the checks SHA is missing", () => {
		const clean = { changedFiles: 0, headCommit: "head" };
		for (const local of [
			null,
			clean,
			{ changedFiles: null, headCommit: null },
			{ changedFiles: 0, headCommit: null },
		])
			expect(describeLocalCheckDivergence(local, data)).toBeNull();
		expect(describeLocalCheckDivergence({ headCommit: "older", changedFiles: 1 }, data)).toBe(
			"Uncommitted local changes not included in these checks",
		);
		for (const changedFiles of [0, null]) {
			expect(describeLocalCheckDivergence({ changedFiles, headCommit: "older" }, data)).toBe(
				"Local commit differs from the checked commit",
			);
		}
		expect(
			describeLocalCheckDivergence(
				{ ...clean, headCommit: "older" },
				{ ...data, checks: { ...data.checks, commitSha: null } },
			),
		).toBe("Local commit differs from the checked commit");
		expect(
			describeLocalCheckDivergence(
				{ ...clean, headCommit: "older" },
				{ ...data, headCommitSha: null, checks: { ...data.checks, commitSha: null } },
			),
		).toBeNull();
		expect(
			describeLocalCheckDivergence(
				{ ...clean, changedFiles: 1 },
				{ ...data, checks: { ...data.checks, summary: "none" } },
			),
		).toBeNull();
	});
	it("keeps Jira status verbatim when current, explicitly historical when offline, and never infers Done", () => {
		const jira = {
			...entry,
			linkId: "jira",
			lastSuccess: {
				fetchedAt: now,
				data: {
					key: "PROJ-7",
					summary: "Update tests",
					statusName: "Accepted",
					statusCategory: "done" as const,
					issueType: null,
					assignee: null,
					url: "https://jira.example/browse/PROJ-7",
				},
			},
		};
		expect(presentJiraIssue({ entry: jira, linkId: "jira", now }).status).toBe("Accepted");
		expect(presentJiraIssue({ entry: jira, linkId: "jira", now, transportFailed: true })).toMatchObject({
			status: "Last reported: Accepted",
			stale: true,
		});
		expect(presentJiraIssue({ entry: { ...jira, lastSuccess: null }, linkId: "jira", now }).status).toBeNull();
	});
	it.each([
		[0, "just now"],
		[-3, "just now"],
		[60_000, "1 minute ago"],
		[60 * 60_000, "1 hour ago"],
		[24 * 60 * 60_000, "1 day ago"],
	] as const)("formats the relative time for %sms", (age, label) => {
		expect(formatLastChecked(now - age, now)).toBe(`Last checked ${label}`);
	});
});
