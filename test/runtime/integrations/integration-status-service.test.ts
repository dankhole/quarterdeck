import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeBoardCard, RuntimeBoardData } from "../../../src/core/api/board.js";
import {
	EMPTY_RUNTIME_PROJECT_INTEGRATION_SETTINGS,
	type RuntimeProjectIntegrationSettings,
} from "../../../src/core/api/integrations.js";
import { TaskResourceOperationCoordinator } from "../../../src/core/task-resource-operation-coordinator.js";
import type { IntegrationAuth, ProjectIntegrationSettingsService } from "../../../src/integrations/contracts.js";
import { IntegrationHttpClient } from "../../../src/integrations/http-client.js";
import { createIntegrationsApi } from "../../../src/integrations/integrations-api-impl.js";
import type { IntegrationStatusService } from "../../../src/integrations/status-service.js";
import { runtimeAppRouter } from "../../../src/trpc/app-router.js";
import type { RuntimeTrpcContext } from "../../../src/trpc/app-router-context.js";
import { githubCheck, githubPullRequestResponse } from "./integration-provider-fixtures.js";

const start = 1_000_000;
const scope = { projectId: "project-1", projectPath: "/fake/project-1" };
const auth: IntegrationAuth = { kind: "bearer", source: "saved", token: "test-token" };
const repos = (baseUrl = "https://git.example"): RuntimeProjectIntegrationSettings => ({
	repoHost: { kind: "github", baseUrl },
	jira: null,
});
const task = (id = "task-1", linkId = "link-1", url = "https://git.example/org/repo/pull/1"): RuntimeBoardCard => ({
	id,
	prompt: "Prompt",
	title: "Example task",
	baseRef: "main",
	createdAt: 1,
	updatedAt: 1,
	pullRequestLink: {
		linkId,
		url,
		host: "git.example",
		provider: "github",
		namespace: "org",
		repo: "repo",
		number: 1,
		linkedAt: 1,
	},
});
const request = (taskId = "task-1", linkId = "link-1") => ({
	tasks: [{ taskId, pullRequestLinkId: linkId, jiraLinkId: null }],
});
const requestsFor = (cards: RuntimeBoardCard[]) => ({
	tasks: cards.flatMap((card) => request(card.id, card.pullRequestLink?.linkId).tasks),
});
const refresh = { taskId: "task-1" };

async function settleBatches(turns = 30): Promise<void> {
	for (let i = 0; i < turns; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

function graphqlNumber(options: RequestInit | undefined): number {
	const payload = JSON.parse(String(options?.body)) as { variables: { number: number } };
	return payload.variables.number;
}
const services: IntegrationStatusService[] = [];

function deferred<T>() {
	let resolve: (result: T) => void = () => {};
	const promise = new Promise<T>((accept) => {
		resolve = accept;
	});
	return { promise, resolve };
}

function harness() {
	const cards = new Map<string, RuntimeBoardCard[]>([[scope.projectId, [task()]]]);
	const configurations = new Map<string, RuntimeProjectIntegrationSettings>();
	const fetchImpl = vi.fn<typeof fetch>();
	const cache = { load: vi.fn(async () => []), save: vi.fn(async () => {}), remove: vi.fn(async () => {}) };
	const getAuth = vi.fn<() => Promise<IntegrationAuth>>().mockResolvedValue(auth);
	const readBoard = vi.fn<(projectId: string) => RuntimeBoardCard[] | undefined>((projectId) => cards.get(projectId));
	const settings: ProjectIntegrationSettingsService = {
		resetCredentialBackoff: vi.fn(),
		getSettings: async (projectId) => configurations.get(projectId) ?? repos(),
		credentialStoreAvailable: true,
		getCredentialState: async () => "missing",
		resolveRepoHostAuth: getAuth,
		resolveJiraAuth: getAuth,
		setCredential: async () => ({ status: "ok" }),
		clearCredential: async () => ({ status: "ok" }),
		saveSettings: async (projectId, config) => {
			configurations.set(projectId, config);
		},
		forgetProject: async () => {},
	};
	const { status, api } = createIntegrationsApi({
		settings,
		cache,
		http: new IntegrationHttpClient(fetchImpl),
		withBoard: async <T>(projectId: string, observe: (board: RuntimeBoardData) => T) => {
			const projectCards = readBoard(projectId);
			return projectCards ? observe({ columns: [{ id: "review", title: "Review", cards: projectCards }] }) : null;
		},
	});
	services.push(status);
	return { api, fetchImpl, cards, configurations, getAuth, status, cache, settings, readBoard };
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	vi.setSystemTime(start);
});

afterEach(async () => {
	for (const status of services.splice(0)) await status.dispose(false);
	vi.useRealTimers();
});

describe("integration status scheduling", () => {
	it("returns a cold status immediately and coalesces polls with a manual refresh in flight", async () => {
		const { api, fetchImpl } = harness();
		const response = deferred<Response>();
		fetchImpl.mockReturnValue(response.promise);
		const first = await api.getTaskStatuses(scope, request());
		expect(first.pullRequests).toMatchObject([{ tracked: true, refreshing: true, stale: true, lastSuccess: null }]);
		const second = await api.getTaskStatuses(scope, request());
		expect(second.pullRequests[0]?.refreshing).toBe(true);
		const forced = api.refreshTask(scope, refresh);
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		response.resolve(githubPullRequestResponse());
		expect((await forced).pullRequests).toMatchObject([
			{ refreshing: false, stale: false, lastAttempt: { outcome: "ok" } },
		]);
	});

	it("paces unreachable origins exponentially across projects, without stalling another origin", async () => {
		const { api, fetchImpl, cards, configurations } = harness();
		const secondScope = { ...scope, projectId: "project-2" };
		const thirdScope = { ...scope, projectId: "project-3" };
		cards.set(secondScope.projectId, [task()]);
		cards.set(thirdScope.projectId, [task("task-1", "link-1", "https://healthy.example/org/repo/pull/1")]);
		configurations.set(thirdScope.projectId, repos("https://healthy.example"));
		fetchImpl.mockImplementation(async (url) => {
			if (url.toString().startsWith("https://git.example/")) throw new Error("network offline");
			return githubPullRequestResponse();
		});
		await api.getTaskStatuses(scope, request());
		await vi.advanceTimersByTimeAsync(0);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect((await api.getTaskStatuses(scope, request())).pullRequests).toMatchObject([
			{ stale: true, lastAttempt: { outcome: "unreachable" } },
		]);
		await api.getTaskStatuses(secondScope, request());
		await api.getTaskStatuses(thirdScope, request());
		await vi.advanceTimersByTimeAsync(29_999);
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		await api.getTaskStatuses(secondScope, request());
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		await api.getTaskStatuses(secondScope, request());
		await vi.advanceTimersByTimeAsync(59_999);
		expect(fetchImpl).toHaveBeenCalledTimes(3);
		await api.getTaskStatuses(scope, request());
		expect(fetchImpl).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(1);
		await api.getTaskStatuses(scope, request());
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchImpl).toHaveBeenCalledTimes(4);
	});

	it("starts at most two cold origins globally and caps explicit refresh waiting", async () => {
		const { api, fetchImpl, cards, configurations } = harness();
		const response = deferred<Response>();
		fetchImpl.mockReturnValue(response.promise);
		for (let index = 1; index <= 3; index++) {
			const projectId = `project-${index}`;
			const baseUrl = `https://git${index}.example`;
			configurations.set(projectId, repos(baseUrl));
			const projectCards = Array.from({ length: 4 }, (_, i) =>
				task(`task-${i + 1}`, `link-${i + 1}`, `${baseUrl}/org/repo/pull/1`),
			);
			cards.set(projectId, projectCards);
			await api.getTaskStatuses(
				{ ...scope, projectId },
				{ tasks: projectCards.flatMap((card) => request(card.id, card.pullRequestLink?.linkId).tasks) },
			);
		}
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchImpl.mock.calls.map(([url]) => new URL(url.toString()).host)).toEqual([
			"git1.example",
			"git2.example",
		]);
		const result = api.refreshTask(scope, refresh);
		await vi.advanceTimersByTimeAsync(12_000);
		expect((await result).pullRequests).toMatchObject([{ refreshing: true, lastSuccess: null }]);
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});
});

describe("integration status identity and freshness", () => {
	it("discards late responses when the board replaces or deletes a link", async () => {
		const { api, fetchImpl, cards, cache } = harness();
		const old = deferred<Response>();
		const newer = deferred<Response>();
		fetchImpl.mockReturnValueOnce(old.promise).mockReturnValueOnce(newer.promise);
		const initial = api.refreshTask(scope, refresh);
		await vi.advanceTimersByTimeAsync(0);
		cards.set(scope.projectId, [task("task-1", "link-2")]);
		old.resolve(githubPullRequestResponse({ nodes: [githubCheck("Old")] }));
		expect((await initial).pullRequests).toMatchObject([
			{ linkId: "link-2", stale: true, lastSuccess: null, lastAttempt: null },
		]);
		expect((await api.getTaskStatuses(scope, request())).pullRequests).toEqual([]);
		const replacement = api.refreshTask(scope, refresh);
		await vi.advanceTimersByTimeAsync(0);
		cards.set(scope.projectId, []);
		newer.resolve(githubPullRequestResponse());
		expect((await replacement).pullRequests).toEqual([]);
		await vi.advanceTimersByTimeAsync(500);
		expect(cache.save).not.toHaveBeenCalled();
	});

	it("replaces old checks atomically on a new head and retains the latest full snapshot on failure", async () => {
		const { api, fetchImpl } = harness();
		const oldHead = "a".repeat(40);
		const newHead = "b".repeat(40);
		fetchImpl
			.mockResolvedValueOnce(githubPullRequestResponse({ head: oldHead, nodes: [githubCheck("Old")] }))
			.mockResolvedValueOnce(githubPullRequestResponse({ head: newHead, nodes: [] }))
			.mockRejectedValueOnce(new Error("transport failure"));
		expect((await api.refreshTask(scope, refresh)).pullRequests).toMatchObject([
			{ stale: false, lastSuccess: { data: { headCommitSha: oldHead, checks: { summary: "passed" } } } },
		]);
		await vi.advanceTimersByTimeAsync(1);
		const entry = (await api.refreshTask(scope, refresh)).pullRequests[0];
		expect(entry).toMatchObject({
			stale: false,
			lastSuccess: { data: { headCommitSha: newHead, checks: { summary: "none", commitSha: newHead, items: [] } } },
		});
		await vi.advanceTimersByTimeAsync(1);
		expect((await api.refreshTask(scope, refresh)).pullRequests).toMatchObject([
			{ stale: true, lastAttempt: { outcome: "unreachable" }, lastSuccess: entry?.lastSuccess },
		]);
	});

	it("marks a cached success stale only after two windows if the pending refresh has not completed", async () => {
		const { api, fetchImpl } = harness();
		fetchImpl.mockResolvedValueOnce(githubPullRequestResponse()).mockReturnValue(deferred<Response>().promise);
		await api.refreshTask(scope, refresh);
		await vi.advanceTimersByTimeAsync(120_000);
		expect((await api.getTaskStatuses(scope, request())).pullRequests).toMatchObject([
			{ stale: false, refreshing: true },
		]);
		await vi.advanceTimersByTimeAsync(1);
		expect((await api.getTaskStatuses(scope, request())).pullRequests).toMatchObject([
			{ stale: true, refreshing: true },
		]);
	});

	it("suppresses status and does not resolve auth when unconfigured or when the trusted link origin differs", async () => {
		const { api, fetchImpl, cards, getAuth, configurations } = harness();
		configurations.set(scope.projectId, EMPTY_RUNTIME_PROJECT_INTEGRATION_SETTINGS);
		expect((await api.getTaskStatuses(scope, request())).pullRequests).toMatchObject([
			{ tracked: false, stale: true, refreshing: false },
		]);
		configurations.set(scope.projectId, repos());
		cards.set(scope.projectId, [task("task-1", "link-1", "https://other.example/org/repo/pull/1")]);
		expect((await api.refreshTask(scope, refresh)).pullRequests).toMatchObject([
			{ tracked: false, stale: true, lastSuccess: null },
		]);
		expect(
			await api.previewPullRequestLink(scope, { url: "https://git.example:9443/org/repo/pull/1" }),
		).toMatchObject({ valid: true, tracked: false, outcome: "not_configured" });
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(getAuth).not.toHaveBeenCalled();
	});

	it("reports missing credentials for both status and preview without doing network work", async () => {
		const { api, fetchImpl, getAuth } = harness();
		getAuth.mockResolvedValue({ kind: "none", state: "missing" });
		expect((await api.refreshTask(scope, refresh)).pullRequests).toMatchObject([
			{ tracked: true, stale: true, lastAttempt: { outcome: "auth_missing" }, lastSuccess: null },
		]);
		expect(await api.previewPullRequestLink(scope, { url: "https://git.example/org/repo/pull/1" })).toMatchObject({
			valid: true,
			tracked: true,
			outcome: "auth_missing",
			preview: null,
		});
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});

it.each(["auth_missing", "auth_rejected"] as const)(
	"pauses automatic status for the project target after %s until a deliberate retry",
	async (outcome) => {
		const { api, fetchImpl, cards, getAuth, settings } = harness();
		cards.set(scope.projectId, [task(), task("task-2", "link-2")]);
		if (outcome === "auth_missing") getAuth.mockResolvedValueOnce({ kind: "none", state: "missing" });
		else fetchImpl.mockResolvedValueOnce(new Response(null, { status: 401 }));
		await api.getTaskStatuses(scope, { tasks: [...request().tasks, ...request("task-2", "link-2").tasks] });
		await vi.advanceTimersByTimeAsync(0);
		await new Promise<void>((resolve) => setImmediate(resolve));
		await vi.advanceTimersByTimeAsync(2 * 60_000);
		const sibling = await api.getTaskStatuses(scope, request("task-2", "link-2"));
		expect(sibling.pullRequests).toMatchObject([{ refreshing: false, stale: true, lastAttempt: { outcome } }]);
		expect(getAuth).toHaveBeenCalledTimes(1);
		fetchImpl.mockResolvedValueOnce(Response.json({ data: { viewer: { login: "test-user" } } }));
		expect(await api.testConnection(scope, { target: "repo_host" })).toMatchObject({
			outcome: "ok",
			account: "test-user",
		});
		if (outcome === "auth_rejected") {
			expect(settings.resetCredentialBackoff).toHaveBeenCalledWith(scope.projectId, "repo_host", {
				dropCachedSecret: true,
			});
		} else {
			expect(settings.resetCredentialBackoff).toHaveBeenCalledWith(scope.projectId, "repo_host");
		}
		fetchImpl.mockResolvedValueOnce(githubPullRequestResponse());
		await api.getTaskStatuses(scope, request("task-2", "link-2"));
		await vi.advanceTimersByTimeAsync(0);
		expect(getAuth).toHaveBeenCalledTimes(3);
	},
);

it("rejects different installation contexts on the same Jira or Bitbucket origin", async () => {
	const { api, fetchImpl, configurations, cards, getAuth } = harness();
	configurations.set(scope.projectId, {
		repoHost: { kind: "bitbucket_server", baseUrl: "https://git.example/bb-prod" },
		jira: { baseUrl: "https://git.example/jira-prod", authMode: "bearer", username: null },
	});
	const otherRepo = "https://git.example/bb-test/projects/TEAM/repos/repo/pull-requests/1";
	const otherJira = "https://git.example/jira-test/secure/board?selectedIssue=TEAM-3";
	cards.set(scope.projectId, [
		{
			...task("task-1", "link-1", otherRepo),
			jiraLink: { linkId: "jira-1", url: otherJira, host: "git.example", key: "TEAM-3", linkedAt: 1 },
		},
	]);
	expect(await api.previewPullRequestLink(scope, { url: otherRepo })).toMatchObject({ valid: true, tracked: false });
	expect(await api.previewJiraLink(scope, { input: otherJira })).toMatchObject({
		valid: true,
		tracked: false,
		link: { url: otherJira },
	});
	expect(await api.previewJiraLink(scope, { input: "https://git.example/jira-test/browse/TEAM-3" })).toMatchObject({
		valid: true,
		tracked: false,
	});
	expect(await api.refreshTask(scope, refresh)).toMatchObject({
		pullRequests: [{ tracked: false }],
		jiraIssues: [{ tracked: false }],
	});
	expect(getAuth).not.toHaveBeenCalled();
	expect(fetchImpl).not.toHaveBeenCalled();
	fetchImpl.mockResolvedValueOnce(
		Response.json({ key: "TEAM-3", fields: { summary: "Issue", status: { name: "Open" } } }),
	);
	const result = await api.previewJiraLink(scope, {
		input: "https://git.example/jira-prod/secure/board?selectedIssue=TEAM-3",
	});
	expect(result).toMatchObject({ valid: true, tracked: true, outcome: "ok" });
	expect(fetchImpl.mock.calls[0]?.[0].toString()).toBe(
		"https://git.example/jira-prod/rest/api/2/issue/TEAM-3?fields=summary,status,assignee,issuetype",
	);
});

it("keeps polling a second PR when the first PR's check rollup was forbidden", async () => {
	const { api, fetchImpl, cards } = harness();
	const second = task("task-2", "link-2", "https://git.example/org/repo/pull/2");
	cards.set(scope.projectId, [task(), second]);
	fetchImpl
		.mockResolvedValueOnce(
			githubPullRequestResponse({
				errors: [
					{ type: "FORBIDDEN", path: ["repository", "pullRequest", "headRef", "target", "statusCheckRollup"] },
				],
			}),
		)
		.mockResolvedValueOnce(githubPullRequestResponse({ number: 2, nodes: [githubCheck()] }));
	await api.getTaskStatuses(scope, requestsFor([task(), second]));
	await settleBatches();
	expect((await api.getTaskStatuses(scope, requestsFor([task(), second]))).pullRequests).toMatchObject([
		{ lastAttempt: { outcome: "ok" }, lastSuccess: { data: { number: 1, checks: { summary: "unavailable" } } } },
		{ lastAttempt: { outcome: "ok" }, lastSuccess: { data: { number: 2, checks: { summary: "passed" } } } },
	]);
});

describe("deferred Bitbucket checks", () => {
	const baseUrl = "https://git.example/bb";
	const url = `${baseUrl}/projects/TEAM/repos/repo/pull-requests/1`;
	const pullRequest = (head: string, deferChecks = false) =>
		Response.json(
			{ id: 1, state: "OPEN", title: `Change ${head}`, fromRef: { latestCommit: head } },
			deferChecks ? { headers: { "x-ratelimit-remaining": "0" } } : undefined,
		);
	const builds = (key: string) => Response.json({ isLastPage: true, values: [{ key, state: "SUCCESSFUL" }] });

	async function passedHead() {
		const context = harness();
		const { api, configurations, cards, fetchImpl } = context;
		configurations.set(scope.projectId, { repoHost: { kind: "bitbucket_server", baseUrl }, jira: null });
		cards.set(scope.projectId, [task("task-1", "link-1", url)]);
		fetchImpl.mockResolvedValueOnce(pullRequest("aaa")).mockResolvedValueOnce(builds("old"));
		const initial = (await api.refreshTask(scope, refresh)).pullRequests[0];
		expect(initial).toMatchObject({
			stale: false,
			lastSuccess: { data: { headCommitSha: "aaa", checks: { summary: "passed" } } },
		});
		return { ...context, initial };
	}

	it("retires the old pass on a new head, including on the next poll, and retries as soon as admitted", async () => {
		const { api, fetchImpl, cache } = await passedHead();
		fetchImpl
			.mockResolvedValueOnce(pullRequest("bbb", true))
			.mockResolvedValueOnce(pullRequest("bbb"))
			.mockResolvedValueOnce(builds("new"));
		const lastSuccess = {
			data: {
				headCommitSha: "bbb",
				checks: { commitSha: "bbb", summary: "unavailable", items: [], truncated: false },
			},
		};
		const [deferredStatus] = (await api.refreshTask(scope, refresh)).pullRequests;
		expect(deferredStatus).toMatchObject({ stale: true, lastAttempt: { outcome: "busy" }, lastSuccess });
		await vi.advanceTimersByTimeAsync(500);
		expect(cache.save).toHaveBeenLastCalledWith(scope.projectId, [
			expect.objectContaining({ lastAttempt: null, lastSuccess: deferredStatus?.lastSuccess }),
		]);
		expect((await api.getTaskStatuses(scope, request())).pullRequests).toMatchObject([
			{ stale: true, refreshing: false, lastAttempt: null, lastSuccess },
		]);
		expect(fetchImpl).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(29_500);
		expect((await api.getTaskStatuses(scope, request())).pullRequests).toMatchObject([
			{ stale: true, refreshing: true, lastAttempt: null, lastSuccess },
		]);
		await settleBatches();
		expect((await api.getTaskStatuses(scope, request())).pullRequests).toMatchObject([
			{
				stale: false,
				lastAttempt: { outcome: "ok" },
				lastSuccess: {
					data: {
						headCommitSha: "bbb",
						checks: { commitSha: "bbb", summary: "passed", items: [{ name: "new" }] },
					},
				},
			},
		]);
		expect(fetchImpl.mock.calls.at(-1)?.[0].toString()).toContain("/commits/bbb/builds");
	});

	async function failedBatch(failure: "throws" | "returns null") {
		const context = await passedHead();
		const { api, fetchImpl, readBoard } = context;
		await vi.advanceTimersByTimeAsync(60_000);
		fetchImpl.mockImplementationOnce(async () => {
			readBoard.mockImplementationOnce(() => {
				if (failure === "throws") throw new Error("temporary board read failure");
				return undefined;
			});
			return pullRequest("bbb", true);
		});
		await api.getTaskStatuses(scope, request());
		await settleBatches();
		expect(fetchImpl).toHaveBeenCalledTimes(3);
		return context;
	}

	it.each(["throws", "returns null"] as const)("revalidates the new head when the batch read %s", async (failure) => {
		const { api, fetchImpl, cache } = await failedBatch(failure);
		await vi.advanceTimersByTimeAsync(500);
		// Neither the superseded snapshot nor an unvalidated head should survive a restart.
		expect(cache.save).toHaveBeenLastCalledWith(scope.projectId, []);
		expect((await api.getTaskStatuses(scope, request())).pullRequests).toMatchObject([
			{
				stale: true,
				refreshing: false,
				lastAttempt: null,
				lastSuccess: { data: { headCommitSha: "bbb", checks: { summary: "unavailable", items: [] } } },
			},
		]);
		fetchImpl.mockResolvedValueOnce(pullRequest("bbb")).mockResolvedValueOnce(builds("new"));
		await vi.advanceTimersByTimeAsync(29_500);
		expect((await api.getTaskStatuses(scope, request())).pullRequests[0]?.refreshing).toBe(true);
		await settleBatches();
		expect((await api.getTaskStatuses(scope, request())).pullRequests).toMatchObject([
			{ stale: false, lastSuccess: { data: { checks: { commitSha: "bbb", summary: "passed" } } } },
		]);
	});

	it("discards a pending head if the link is replaced before the next successful board read", async () => {
		const { api, cards } = await failedBatch("throws");
		cards.set(scope.projectId, [task("task-1", "link-2", url)]);
		expect((await api.getTaskStatuses(scope, request("task-1", "link-2"))).pullRequests).toMatchObject([
			{ linkId: "link-2", stale: true, lastAttempt: null, lastSuccess: null },
		]);
	});

	it("keeps the original same-head snapshot and retry timing after an automatic deferral", async () => {
		const { api, fetchImpl, initial } = await passedHead();
		fetchImpl
			.mockResolvedValueOnce(pullRequest("aaa", true))
			.mockResolvedValueOnce(pullRequest("aaa"))
			.mockResolvedValueOnce(builds("updated"));
		await vi.advanceTimersByTimeAsync(60_000);
		await api.getTaskStatuses(scope, request());
		await settleBatches();
		expect(fetchImpl).toHaveBeenCalledTimes(3);
		expect((await api.getTaskStatuses(scope, request())).pullRequests).toEqual([initial]);
		await vi.advanceTimersByTimeAsync(30_000);
		expect((await api.getTaskStatuses(scope, request())).pullRequests[0]?.refreshing).toBe(true);
		await settleBatches();
		expect((await api.getTaskStatuses(scope, request())).pullRequests).toMatchObject([
			{ lastSuccess: { data: { checks: { items: [{ name: "updated" }] } } } },
		]);
	});

	it("does not invalidate the cache when the configuration changed during the PR read", async () => {
		const { api, configurations, fetchImpl, initial } = await passedHead();
		const response = deferred<Response>();
		fetchImpl.mockReturnValueOnce(response.promise);
		const pending = api.refreshTask(scope, refresh);
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchImpl).toHaveBeenCalledTimes(3);
		configurations.set(scope.projectId, EMPTY_RUNTIME_PROJECT_INTEGRATION_SETTINGS);
		response.resolve(pullRequest("bbb", true));
		expect((await pending).pullRequests).toMatchObject([{ tracked: false, lastSuccess: null }]);
		configurations.set(scope.projectId, { repoHost: { kind: "bitbucket_server", baseUrl }, jira: null });
		expect((await api.getTaskStatuses(scope, request())).pullRequests).toEqual([initial]);
	});
});

it("uses a remembered legacy Bitbucket route for 12 PRs and doesn't store a partial result when the budget runs out", async () => {
	const { api, fetchImpl, cards, configurations } = harness();
	const context = "https://git.example/bb";
	configurations.set(scope.projectId, { repoHost: { kind: "bitbucket_server", baseUrl: context }, jira: null });
	const team = Array.from({ length: 15 }, (_, i) =>
		task(`task-${i + 1}`, `link-${i + 1}`, `${context}/projects/TEAM/repos/repo/pull-requests/${i + 1}`),
	);
	fetchImpl.mockImplementation(async (url) => {
		const path = new URL(url.toString()).pathname;
		if (path.includes("/api/latest/")) return new Response(null, { status: 404 });
		if (path.includes("/build-status/"))
			return Response.json({ isLastPage: true, values: [{ key: "build", state: "SUCCESSFUL" }] });
		return Response.json({
			id: Number(path.split("/").at(-1)),
			state: "OPEN",
			title: "PR",
			fromRef: { latestCommit: "abc" },
		});
	});
	cards.set(scope.projectId, team.slice(0, 12));
	await api.getTaskStatuses(scope, requestsFor(team.slice(0, 12)));
	await settleBatches();
	expect(fetchImpl).toHaveBeenCalledTimes(25);
	expect(fetchImpl.mock.calls.filter(([url]) => url.toString().includes("/api/latest/")).length).toBe(1);
	expect(
		(await api.getTaskStatuses(scope, requestsFor(team.slice(0, 12)))).pullRequests.map(
			(entry) => entry.lastSuccess?.data.checks.summary,
		),
	).toEqual(Array(12).fill("passed"));
	cards.set(scope.projectId, team);
	await api.getTaskStatuses(scope, requestsFor(team));
	await settleBatches();
	expect(fetchImpl).toHaveBeenCalledTimes(30);
	const additional = (await api.getTaskStatuses(scope, requestsFor(team.slice(12)))).pullRequests;
	expect(additional.filter((entry) => entry.lastSuccess?.data.checks.summary === "passed")).toHaveLength(2);
	expect(additional.filter((entry) => entry.lastAttempt === null && entry.lastSuccess === null)).toHaveLength(1);
});

it("marks sibling statuses stale on connectivity failure without changing their attempts, then recovers on an HTTP error", async () => {
	const { api, cards, fetchImpl } = harness();
	const second = task("task-2", "link-2", "https://git.example/org/repo/pull/2");
	cards.set(scope.projectId, [task(), second]);
	fetchImpl.mockImplementation(async (_url, options) => githubPullRequestResponse({ number: graphqlNumber(options) }));
	await api.refreshTask(scope, refresh);
	const initial = (await api.refreshTask(scope, { taskId: second.id })).pullRequests[0]?.lastAttempt;
	fetchImpl.mockRejectedValueOnce(new Error("offline"));
	await api.refreshTask(scope, refresh);
	expect((await api.getTaskStatuses(scope, requestsFor([second]))).pullRequests).toMatchObject([
		{ stale: true, lastAttempt: initial },
	]);
	fetchImpl.mockResolvedValueOnce(new Response(null, { status: 503 }));
	expect(await api.testConnection(scope, { target: "repo_host" })).toMatchObject({ outcome: "error" });
	expect((await api.getTaskStatuses(scope, requestsFor([second]))).pullRequests).toMatchObject([
		{ stale: false, lastAttempt: initial },
	]);
});

it("shares oldest-first scheduling across polls with more than a batch and the origin budget", async () => {
	const { api, cards, fetchImpl } = harness();
	const secondScope = { ...scope, projectId: "project-2" };
	const make = (from: number, to: number) =>
		Array.from({ length: to - from + 1 }, (_, index) => {
			const number = from + index;
			return task(`task-${number}`, `link-${number}`, `https://git.example/org/repo/pull/${number}`);
		});
	const projectA = make(1, 50);
	const projectB = make(51, 70);
	cards.set(scope.projectId, projectA);
	cards.set(secondScope.projectId, projectB);
	fetchImpl.mockImplementation(async (_url, options) => githubPullRequestResponse({ number: graphqlNumber(options) }));
	await api.getTaskStatuses(scope, requestsFor(projectA));
	await settleBatches(40);
	expect(fetchImpl.mock.calls.map(([, options]) => graphqlNumber(options))).toEqual(
		Array.from({ length: 30 }, (_, i) => i + 1),
	);
	await vi.advanceTimersByTimeAsync(120_000);
	const gate = deferred<void>();
	fetchImpl.mockImplementation(async (_url, options) => {
		await gate.promise;
		return githubPullRequestResponse({ number: graphqlNumber(options) });
	});
	await api.getTaskStatuses(scope, requestsFor(projectA));
	await api.getTaskStatuses(secondScope, requestsFor(projectB));
	gate.resolve();
	await settleBatches(40);
	expect(fetchImpl.mock.calls.slice(30).map(([, options]) => graphqlNumber(options))).toEqual(
		Array.from({ length: 30 }, (_, i) => i + 31),
	);
});

it("returns observationFailed on a board read failure, not on an authoritative empty board", async () => {
	const { api, cards, readBoard } = harness();
	readBoard.mockImplementationOnce(() => {
		throw new Error("board error");
	});
	expect(await api.getTaskStatuses(scope, request())).toMatchObject({ observationFailed: true, pullRequests: [] });
	cards.set(scope.projectId, []);
	expect((await api.getTaskStatuses(scope, request())).observationFailed).toBeUndefined();
});

it("retries an unavailable credential store after its cooldown rather than pausing the target permanently", async () => {
	const { api, fetchImpl, getAuth, cards } = harness();
	const second = task("task-2", "link-2");
	cards.set(scope.projectId, [task(), second]);
	getAuth.mockResolvedValueOnce({ kind: "none", state: "unavailable" });
	expect((await api.refreshTask(scope, refresh)).pullRequests).toMatchObject([
		{ lastAttempt: { outcome: "credential_store_unavailable" } },
	]);
	expect((await api.getTaskStatuses(scope, requestsFor([second]))).pullRequests).toMatchObject([
		{ refreshing: false },
	]);
	expect(fetchImpl).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(60_000);
	fetchImpl.mockResolvedValueOnce(githubPullRequestResponse());
	await api.getTaskStatuses(scope, requestsFor([second]));
	await settleBatches();
	expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it("surfaces local deferrals as busy for explicit actions without storing a host attempt", async () => {
	const { api, fetchImpl } = harness();
	const response = deferred<Response>();
	fetchImpl.mockReturnValue(response.promise);
	const preview = api.previewPullRequestLink(scope, { url: "https://git.example/org/repo/pull/1" });
	await vi.advanceTimersByTimeAsync(0);
	expect(await api.testConnection(scope, { target: "repo_host" })).toMatchObject({ outcome: "busy" });
	expect((await api.refreshTask(scope, refresh)).pullRequests).toMatchObject([
		{ lastAttempt: { outcome: "busy" }, lastSuccess: null },
	]);
	expect((await api.getTaskStatuses(scope, request())).pullRequests).toMatchObject([{ lastAttempt: null }]);
	response.resolve(githubPullRequestResponse());
	await preview;
});

it("stretches the automatic interval for busy origins so a new link gets a turn", async () => {
	const { api, cards, fetchImpl } = harness();
	const first = Array.from({ length: 30 }, (_, n) => task(`task-${n}`, `link-${n}`));
	cards.set(scope.projectId, first);
	fetchImpl.mockImplementation(async () => githubPullRequestResponse());
	const requests = (items: RuntimeBoardCard[]) => ({
		tasks: items.flatMap((card) => request(card.id, card.pullRequestLink?.linkId).tasks),
	});
	await api.getTaskStatuses(scope, requests(first));
	// Drain the real setImmediate batch turns without advancing the fake polling clock.
	for (let i = 0; i < 30; i++) await new Promise<void>((resolve) => setImmediate(resolve));
	expect(fetchImpl).toHaveBeenCalledTimes(30);
	await vi.advanceTimersByTimeAsync(60_000);
	const all = [...first, task("task-new", "link-new")];
	cards.set(scope.projectId, all);
	const result = await api.getTaskStatuses(scope, requests(all));
	expect(result.pullRequests.filter((entry) => entry.refreshing).map((entry) => entry.taskId)).toEqual(["task-new"]);
});

it("a credential change releases an auth pause and ignores a pre-change connection test", async () => {
	const { api, cards, fetchImpl, getAuth, settings } = harness();
	cards.set(scope.projectId, [task(), task("task-2", "link-2")]);
	getAuth.mockResolvedValueOnce({ kind: "none", state: "missing" });
	await api.refreshTask(scope, refresh);
	expect(settings.resetCredentialBackoff).toHaveBeenCalledWith(scope.projectId, "repo_host");
	const old = deferred<Response>();
	fetchImpl.mockReturnValueOnce(old.promise);
	const test = api.testConnection(scope, { target: "repo_host" });
	await vi.advanceTimersByTimeAsync(0);
	await api.setCredential(scope, {
		target: "repo_host",
		token: "changed-token",
		expectedBaseUrl: "https://git.example",
	});
	old.resolve(new Response(null, { status: 401 }));
	await test;
	fetchImpl.mockResolvedValueOnce(githubPullRequestResponse());
	const next = await api.getTaskStatuses(scope, request("task-2", "link-2"));
	expect(next.pullRequests).toMatchObject([{ refreshing: true, lastAttempt: null }]);
});

it("checks several results against one board read and drops a replaced link in the same batch", async () => {
	const { api, cards, fetchImpl, readBoard } = harness();
	fetchImpl.mockResolvedValueOnce(githubPullRequestResponse());
	await api.previewPullRequestLink(scope, { url: "https://git.example/org/repo/pull/1" }); // Warm origin.
	const current = [task(), task("task-2", "link-2"), task("task-3", "link-3")];
	cards.set(scope.projectId, current);
	const ready = deferred<void>();
	fetchImpl.mockImplementation(async () => {
		await ready.promise;
		return githubPullRequestResponse();
	});
	const statuses = {
		tasks: current.map((card) => ({
			taskId: card.id,
			pullRequestLinkId: card.pullRequestLink?.linkId ?? null,
			jiraLinkId: null,
		})),
	};
	await api.getTaskStatuses(scope, statuses);
	await vi.advanceTimersByTimeAsync(0);
	expect(readBoard).toHaveBeenCalledTimes(1);
	expect(fetchImpl).toHaveBeenCalledTimes(4);
	cards.set(scope.projectId, [current[0], task("task-2", "replacement"), current[2]]);
	ready.resolve();
	await vi.advanceTimersByTimeAsync(0);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(readBoard).toHaveBeenCalledTimes(2);
	const entries = await api.getTaskStatuses(scope, statuses);
	expect(entries.pullRequests.map(({ linkId, lastAttempt }) => [linkId, lastAttempt?.outcome])).toEqual([
		["link-1", "ok"],
		["link-3", "ok"],
	]);
});

it("aborts a preview fetch and releases an unresolved settings credential read during disposal", async () => {
	const { api, status, settings, fetchImpl } = harness();
	vi.spyOn(settings, "getCredentialState").mockReturnValue(deferred<"saved">().promise);
	fetchImpl.mockImplementation(
		(_input, options) =>
			new Promise((_, reject) => {
				options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
			}),
	);
	const pendingSettings = api.getSettings(scope);
	const preview = api.previewPullRequestLink(scope, { url: "https://git.example/org/repo/pull/1" });
	await vi.advanceTimersByTimeAsync(0);
	const signal = fetchImpl.mock.calls[0]?.[1]?.signal;
	expect(signal?.aborted).toBe(false);
	await status.dispose();
	expect(signal?.aborted).toBe(true);
	await expect(preview).resolves.toMatchObject({ valid: true, preview: null });
	await expect(pendingSettings).resolves.toMatchObject({
		credentials: { repoHost: "unavailable", jira: "unavailable" },
	});
});

it("debounces status cache writes and prunes gone tasks on the next board observation", async () => {
	const { api, cards, fetchImpl, cache } = harness();
	fetchImpl.mockResolvedValue(githubPullRequestResponse());
	await api.refreshTask(scope, refresh);
	await vi.advanceTimersByTimeAsync(499);
	expect(cache.save).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(cache.save).toHaveBeenLastCalledWith(scope.projectId, [
		expect.objectContaining({ taskId: "task-1", linkId: "link-1" }),
	]);
	cards.set(scope.projectId, []);
	await api.getTaskStatuses(scope, request());
	await vi.advanceTimersByTimeAsync(500);
	expect(cache.save).toHaveBeenLastCalledWith(scope.projectId, []);
});

it("drops cache on project removal without waiting for the network, and ignores the late result", async () => {
	const { api, cards, status, cache, fetchImpl } = harness();
	const response = deferred<Response>();
	fetchImpl.mockReturnValue(response.promise);
	await api.getTaskStatuses(scope, request());
	await vi.advanceTimersByTimeAsync(0);
	const signal = fetchImpl.mock.calls[0]?.[1]?.signal;
	cards.delete(scope.projectId);
	await status.forgetProject(scope.projectId);
	expect(signal?.aborted).toBe(true);
	expect(cache.remove).toHaveBeenCalledWith(scope.projectId);
	expect(await api.getTaskStatuses(scope, request())).toMatchObject({ observationFailed: true });
	expect(cache.load).toHaveBeenCalledTimes(1);
	response.resolve(githubPullRequestResponse());
	await vi.advanceTimersByTimeAsync(500);
	expect(cache.save).not.toHaveBeenCalled();
});

it("bounds shutdown cache flush to one second", async () => {
	const { api, fetchImpl, status, cache } = harness();
	fetchImpl.mockResolvedValue(githubPullRequestResponse());
	cache.save.mockReturnValue(deferred<void>().promise);
	await api.refreshTask(scope, refresh);
	const settled = vi.fn();
	const shutdown = status.dispose().then(settled);
	await vi.advanceTimersByTimeAsync(999);
	expect(cache.save).toHaveBeenCalledTimes(1);
	expect(settled).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	await shutdown;
	expect(settled).toHaveBeenCalledTimes(1);
});

it("passes the displayed URL and shutdown signal, and reports settings changes without suggesting the token changed", async () => {
	const { api, settings, status } = harness();
	const set = vi
		.spyOn(settings, "setCredential")
		.mockResolvedValue({ status: "unavailable", reason: "settings_changed" });
	const clear = vi
		.spyOn(settings, "clearCredential")
		.mockResolvedValue({ status: "unavailable", reason: "settings_changed" });
	const expectedBaseUrl = "https://old.example";
	const target = "repo_host";
	const result = await api.setCredential(scope, { target, token: "new-token", expectedBaseUrl });
	const cleared = await api.clearCredential(scope, { target, expectedBaseUrl });
	expect(set).toHaveBeenCalledWith(scope.projectId, target, "new-token", expectedBaseUrl, { signal: status.signal });
	expect(clear).toHaveBeenCalledWith(scope.projectId, target, expectedBaseUrl, { signal: status.signal });
	for (const response of [result, cleared]) {
		expect(response.credentialWrite).toEqual({
			target,
			status: "failed",
			message: "Settings changed since this form was opened. Reload and try again.",
		});
	}
});

it("does not hold project admission while a credential write is pending and reports shutdown as unconfirmed", async () => {
	const { api, settings, status } = harness();
	const pending = deferred<{ status: "ok" }>();
	const write = vi.spyOn(settings, "setCredential").mockReturnValue(pending.promise);
	const operations = new TaskResourceOperationCoordinator();
	const runProjectOperation: RuntimeTrpcContext["runProjectOperation"] = ({ projectId }, operation) =>
		operations.runProject(projectId, operation);
	const ctx = {
		integrationsApi: api,
		projectScope: scope,
		requestedProjectId: scope.projectId,
		runProjectOperation,
	} as RuntimeTrpcContext;
	const change = runtimeAppRouter
		.createCaller(ctx)
		.integrations.setCredential({ target: "repo_host", token: "new-token", expectedBaseUrl: "https://git.example" });
	await vi.advanceTimersByTimeAsync(0);
	expect(write).toHaveBeenCalledOnce();
	const exclusive = vi.fn(async () => {});
	const removal = operations.runProjectExclusive(scope.projectId, exclusive);
	await vi.advanceTimersByTimeAsync(0);
	expect(exclusive).toHaveBeenCalledOnce();
	await status.dispose();
	expect((await change).credentialWrite).toMatchObject({
		status: "failed",
		message: expect.stringContaining("could not be confirmed"),
	});
	expect(write.mock.calls[0]?.[4]?.signal?.aborted).toBe(true);
	pending.resolve({ status: "ok" });
	await removal;
});

it("does not present an existing saved token as proof a failed credential change succeeded", async () => {
	const { api, settings } = harness();
	vi.spyOn(settings, "getCredentialState").mockResolvedValue("saved");
	vi.spyOn(settings, "setCredential").mockResolvedValue({ status: "unavailable", reason: "secret error details" });
	const result = await api.setCredential(scope, {
		target: "repo_host",
		token: "new-token",
		expectedBaseUrl: "https://git.example",
	});
	expect(result.credentials).toEqual({ repoHost: "saved", jira: "saved" });
	expect(result.credentialWrite).toMatchObject({ target: "repo_host", status: "failed" });
	expect(JSON.stringify(result)).not.toContain("secret error details");
	expect(JSON.stringify(result)).not.toContain("new-token");
});

it("rechecks the configured host after asynchronous credential resolution", async () => {
	const { api, fetchImpl, getAuth, configurations } = harness();
	const credential = deferred<IntegrationAuth>();
	getAuth.mockReturnValue(credential.promise);
	const preview = api.previewPullRequestLink(scope, { url: "https://git.example/org/repo/pull/1" });
	await vi.advanceTimersByTimeAsync(0);
	expect(getAuth).toHaveBeenCalledTimes(1);
	configurations.set(scope.projectId, repos("https://different.example"));
	credential.resolve(auth);
	expect(await preview).toMatchObject({ valid: true, preview: null, outcome: "not_configured" });
	expect(fetchImpl).not.toHaveBeenCalled();
});

it("lets project-wide operations run while settings and previews are waiting for credentials or the host", async () => {
	const { api, fetchImpl, settings } = harness();
	const credential = deferred<"saved">();
	vi.spyOn(settings, "getCredentialState").mockReturnValue(credential.promise);
	const response = deferred<Response>();
	fetchImpl.mockReturnValue(response.promise);
	const operations = new TaskResourceOperationCoordinator();
	const runProjectOperation: RuntimeTrpcContext["runProjectOperation"] = ({ projectId }, operation) =>
		operations.runProject(projectId, operation);
	const ctx = {
		integrationsApi: api,
		projectScope: scope,
		requestedProjectId: scope.projectId,
		runProjectOperation,
	} as RuntimeTrpcContext;
	const caller = runtimeAppRouter.createCaller(ctx).integrations;
	const settingsQuery = caller.getSettings();
	const preview = caller.previewPullRequestLink({ url: "https://git.example/org/repo/pull/1" });
	await vi.advanceTimersByTimeAsync(0);
	expect(fetchImpl).toHaveBeenCalledTimes(1);
	const exclusive = vi.fn(async () => {});
	const removal = operations.runProjectExclusive(scope.projectId, exclusive);
	await vi.advanceTimersByTimeAsync(0);
	expect(exclusive).toHaveBeenCalledTimes(1);
	response.resolve(githubPullRequestResponse());
	credential.resolve("saved");
	await removal;
	expect(await preview).toMatchObject({ valid: true, tracked: true, outcome: "ok" });
	expect((await settingsQuery).credentials).toEqual({ repoHost: "saved", jira: "saved" });
});

it("mounts integrations on the saved project router and rejects unscoped status access", async () => {
	const { api, fetchImpl } = harness();
	fetchImpl.mockResolvedValue(githubPullRequestResponse());
	const runProjectOperation = vi.fn<RuntimeTrpcContext["runProjectOperation"]>(
		async (_scope, operation) => await operation(),
	);
	const ctx = {
		integrationsApi: api,
		projectScope: scope,
		requestedProjectId: scope.projectId,
		runProjectOperation,
	} as unknown as RuntimeTrpcContext;
	const caller = runtimeAppRouter.createCaller(ctx);
	expect(await caller.integrations.refreshTask(refresh)).toMatchObject({
		pullRequests: [{ lastAttempt: { outcome: "ok" } }],
	});
	expect(runProjectOperation).toHaveBeenCalledWith(scope, expect.any(Function), { allowUnavailable: true });
	const unscoped = runtimeAppRouter.createCaller({ ...ctx, requestedProjectId: null });
	await expect(unscoped.integrations.getTaskStatuses(request())).rejects.toMatchObject({ code: "BAD_REQUEST" });
});
