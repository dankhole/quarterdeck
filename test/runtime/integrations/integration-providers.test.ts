import { describe, expect, it, vi } from "vitest";
import type { RuntimeParsedPullRequestLink, RuntimeRepoHostSettings } from "../../../src/core/api/integrations.js";
import type { IntegrationAuth } from "../../../src/integrations/contracts.js";
import { IntegrationHttpClient } from "../../../src/integrations/http-client.js";
import { fetchBitbucketServerPullRequest } from "../../../src/integrations/providers/bitbucket-server.js";
import { fetchGitHubPullRequest } from "../../../src/integrations/providers/github.js";
import { fetchJiraIssue } from "../../../src/integrations/providers/jira.js";
import { githubCheck, githubPullRequestResponse } from "./integration-provider-fixtures.js";

const auth: IntegrationAuth = { kind: "bearer", token: "test-token", source: "saved" };
const ghe: RuntimeRepoHostSettings = { kind: "github", baseUrl: "https://git.example" };
const githubLink: RuntimeParsedPullRequestLink = {
	provider: "github",
	host: "git.example",
	url: "https://git.example/org/repo/pull/1",
	namespace: "org",
	repo: "repo",
	number: 1,
};

describe("GitHub pull request status", () => {
	it("keeps closed-unmerged separate from merged and maps zero checks to none", async () => {
		const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(githubPullRequestResponse({ state: "CLOSED" }));
		const result = await fetchGitHubPullRequest(new IntegrationHttpClient(fetchImpl), ghe, auth, githubLink);
		expect(result).toMatchObject({
			outcome: "ok",
			data: { state: "closed", review: "none", checks: { summary: "none", items: [] } },
		});
		expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
			new URL("https://git.example/api/graphql"),
			expect.objectContaining({ method: "POST", body: expect.stringContaining("headRefOid") }),
		);
	});

	it("uses github.com's fixed API origin and favors failing checks over pending ones, independently of review", async () => {
		const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
			githubPullRequestResponse({
				isDraft: true,
				reviewDecision: "APPROVED",
				nodes: [
					githubCheck("Unit tests", "TIMED_OUT"),
					{
						__typename: "StatusContext",
						context: "Deploy",
						state: "EXPECTED",
						targetUrl: "https://ci.example/deploy?job=10#step-3",
					},
				],
			}),
		);
		const result = await fetchGitHubPullRequest(
			new IntegrationHttpClient(fetchImpl),
			{ ...ghe, baseUrl: "https://github.com" },
			auth,
			{ ...githubLink, host: "github.com", url: "https://github.com/org/repo/pull/1" },
		);
		expect(result).toMatchObject({
			outcome: "ok",
			data: {
				state: "draft",
				review: "approved",
				checks: {
					summary: "failed",
					items: [
						{ name: "Unit tests", state: "failed" },
						{ name: "Deploy", state: "pending", url: "https://ci.example/deploy?job=10" },
					],
				},
			},
		});
		expect(fetchImpl.mock.calls[0]?.[0]).toEqual(new URL("https://api.github.com/graphql"));
	});

	it("uses a matching headRef for a long PR and routes data residency requests to the fixed API host", async () => {
		const head = "a".repeat(40);
		const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
			githubPullRequestResponse({
				head,
				commit: "b".repeat(40),
				nodes: [githubCheck("Wrong commit")],
				ref: {
					target: {
						oid: head,
						statusCheckRollup: {
							state: "PENDING",
							contexts: { totalCount: 1, nodes: [githubCheck("Current tests", "SUCCESS", "IN_PROGRESS")] },
						},
					},
				},
			}),
		);
		const baseUrl = "https://company.ghe.com";
		const result = await fetchGitHubPullRequest(new IntegrationHttpClient(fetchImpl), { ...ghe, baseUrl }, auth, {
			...githubLink,
			host: "company.ghe.com",
			url: `${baseUrl}/org/repo/pull/1`,
		});
		expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
			new URL("https://api.company.ghe.com/graphql"),
			expect.objectContaining({ body: expect.stringContaining("headRef { target") }),
		);
		expect(result).toMatchObject({
			outcome: "ok",
			data: {
				reviewers: null,
				headCommitSha: head,
				checks: { commitSha: head, summary: "pending", items: [{ name: "Current tests" }] },
			},
		});
	});

	it("keeps PR state and review while marking rollup field errors unavailable", async () => {
		const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
			githubPullRequestResponse({
				state: "CLOSED",
				reviewDecision: "REVIEW_REQUIRED",
				nodes: [githubCheck("Partial result")],
				errors: [
					{
						type: "FORBIDDEN",
						path: ["repository", "pullRequest", "headRef", "target", "statusCheckRollup", "contexts"],
					},
				],
			}),
		);
		expect(await fetchGitHubPullRequest(new IntegrationHttpClient(fetchImpl), ghe, auth, githubLink)).toMatchObject({
			outcome: "ok",
			data: { state: "closed", review: "review_required", checks: { summary: "unavailable", items: [] } },
		});
	});

	it("never uses another commit's rollup or passes unknown/incomplete checks", async () => {
		const fetchImpl = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(githubPullRequestResponse({ commit: "b".repeat(40), nodes: [githubCheck()] }))
			.mockResolvedValueOnce(githubPullRequestResponse({ totalCount: 101, nodes: [githubCheck()] }))
			.mockResolvedValueOnce(githubPullRequestResponse({ nodes: [githubCheck("Unknown", "STALE")] }))
			.mockResolvedValueOnce(
				githubPullRequestResponse({ nodes: [githubCheck("New", "NEUTRAL"), githubCheck("Skipped", "SKIPPED")] }),
			);
		const http = new IntegrationHttpClient(fetchImpl);
		for (const summary of ["unavailable", "unavailable", "unavailable", "passed"]) {
			expect(await fetchGitHubPullRequest(http, ghe, auth, githubLink)).toMatchObject({
				outcome: "ok",
				data: { checks: { commitSha: "a".repeat(40), summary } },
			});
		}
	});
});

describe("Bitbucket Server pull request status", () => {
	const settings: RuntimeRepoHostSettings = { kind: "bitbucket_server", baseUrl: "https://bitbucket.example/context" };
	const link: RuntimeParsedPullRequestLink = {
		provider: "bitbucket_server",
		host: "bitbucket.example",
		url: "https://bitbucket.example/context/users/alex/repos/repo/pull-requests/1",
		namespace: "~alex",
		repo: "repo",
		number: 1,
	};
	const pr = () =>
		Response.json({
			id: 1,
			state: "DECLINED",
			title: "Change",
			fromRef: { latestCommit: "bbb", displayId: "feature" },
			toRef: { displayId: "main" },
			reviewers: [{ status: "APPROVED" }, { status: "NEEDS_WORK" }],
		});

	it("follows bounded build-status pages for the PR's head and honors reviewer precedence", async () => {
		const fetchImpl = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(pr())
			.mockResolvedValueOnce(
				Response.json({ values: [{ key: "test", state: "SUCCESSFUL" }], isLastPage: false, nextPageStart: 3 }),
			)
			.mockResolvedValueOnce(Response.json({ values: [{ name: "Deploy", state: "CANCELLED" }], isLastPage: true }));
		const result = await fetchBitbucketServerPullRequest(new IntegrationHttpClient(fetchImpl), settings, auth, link);
		expect(result).toMatchObject({
			outcome: "ok",
			data: {
				state: "closed",
				headCommitSha: "bbb",
				review: "changes_requested",
				reviewers: { approved: 1, changesRequested: 1, pending: 0 },
				checks: {
					summary: "failed",
					commitSha: "bbb",
					items: [
						{ name: "test", state: "passed" },
						{ name: "Deploy", state: "failed" },
					],
				},
			},
		});
		expect(fetchImpl.mock.calls.map(([url]) => url.toString())).toEqual([
			`${settings.baseUrl}/rest/api/1.0/projects/~alex/repos/repo/pull-requests/1`,
			`${settings.baseUrl}/rest/api/latest/projects/~alex/repos/repo/commits/bbb/builds?limit=100&start=0`,
			`${settings.baseUrl}/rest/api/latest/projects/~alex/repos/repo/commits/bbb/builds?limit=99&start=3`,
		]);
	});

	it.each([404, 400])("falls back on scoped listing HTTP %s and reports outstanding reviewers", async (status) => {
		const response = (await pr().json()) as object;
		const fetchImpl = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				Response.json({ ...response, reviewers: [{ status: "APPROVED" }, { status: "UNAPPROVED" }] }),
			)
			.mockResolvedValueOnce(new Response(null, { status }))
			.mockResolvedValueOnce(Response.json({ values: [], isLastPage: true }));
		expect(
			await fetchBitbucketServerPullRequest(new IntegrationHttpClient(fetchImpl), settings, auth, link),
		).toMatchObject({
			outcome: "ok",
			data: {
				review: "review_required",
				reviewers: { approved: 1, changesRequested: 0, pending: 1 },
				checks: { summary: "none" },
			},
		});
		expect(fetchImpl.mock.calls[2]?.[0].toString()).toBe(
			`${settings.baseUrl}/rest/build-status/1.0/commits/bbb?limit=100&start=0`,
		);
	});

	it("carries the observed head but not a partial build list through local deferral", async () => {
		const fetchImpl = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(pr())
			.mockResolvedValueOnce(
				Response.json(
					{ values: [{ key: "test", state: "SUCCESSFUL" }], isLastPage: false, nextPageStart: 3 },
					{ headers: { "x-ratelimit-remaining": "0" } },
				),
			);
		expect(
			await fetchBitbucketServerPullRequest(new IntegrationHttpClient(fetchImpl), settings, auth, link),
		).toMatchObject({
			outcome: "busy",
			deferred: true,
			observed: { headCommitSha: "bbb", checks: { summary: "unavailable", items: [], commitSha: "bbb" } },
		});
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	it("reports checks unavailable without losing a successful PR or retaining a partial page", async () => {
		const fetchImpl = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(pr())
			.mockResolvedValueOnce(
				Response.json({ values: [{ key: "test", state: "SUCCESSFUL" }], isLastPage: false, nextPageStart: 3 }),
			)
			.mockResolvedValueOnce(new Response(null, { status: 500 }));
		expect(
			await fetchBitbucketServerPullRequest(new IntegrationHttpClient(fetchImpl), settings, auth, link),
		).toMatchObject({
			outcome: "ok",
			data: { state: "closed", checks: { summary: "unavailable", items: [], commitSha: "bbb" } },
		});
	});
});

it("uses Jira REST v2's field selection, maps status category and uses Cloud basic auth", async () => {
	const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
		Response.json({
			key: "TEST-2",
			fields: {
				summary: "Issue summary",
				status: { name: "Working", statusCategory: { key: "indeterminate" } },
				issuetype: { name: "Task" },
				assignee: { displayName: "Example Name" },
			},
		}),
	);
	const baseUrl = "https://jira.example/context";
	const link = { url: `${baseUrl}/browse/TEST-2`, host: "jira.example", key: "TEST-2" };
	const result = await fetchJiraIssue(
		new IntegrationHttpClient(fetchImpl),
		{ baseUrl, authMode: "basic", username: "name@example.com" },
		{ kind: "basic", source: "saved", username: "name@example.com", token: "test-token" },
		link,
	);
	expect(result).toMatchObject({
		outcome: "ok",
		data: {
			key: "TEST-2",
			statusCategory: "in_progress",
			assignee: "Example Name",
			issueType: "Task",
			url: link.url,
		},
	});
	expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
		new URL(`${baseUrl}/rest/api/2/issue/TEST-2?fields=summary,status,assignee,issuetype`),
		expect.objectContaining({
			headers: expect.objectContaining({
				Authorization: `Basic ${Buffer.from("name@example.com:test-token").toString("base64")}`,
			}),
		}),
	);
});
