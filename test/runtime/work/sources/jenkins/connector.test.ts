import { describe, expect, it, vi } from "vitest";
import {
	type WorkJenkinsJob,
	workItemFacetSchema,
	workProfileSettingsSchema,
} from "../../../../../src/core/api/work.js";
import {
	canonicalPrGroupKey,
	createJenkinsSourceConnector,
	isJenkinsItemInWatch,
} from "../../../../../src/work/sources/jenkins/index.js";
import type {
	WorkCredentialAccess,
	WorkHttpClient,
	WorkHttpResult,
	WorkSourceContext,
} from "../../../../../src/work/types.js";

const source = createJenkinsSourceConnector();
const host = "https://ci.example.com/jenkins";
const jobPath = "/jenkins/job/acme/job/sample";
const at = 1_700_000_000_000;
const secret = "synthetic-token";
const ok = (body: unknown, headers: Record<string, string> = {}): WorkHttpResult => ({
	kind: "ok",
	status: 200,
	headers,
	body,
});
const httpError = (status: number, headers: Record<string, string> = {}): WorkHttpResult => ({
	kind: "http_error",
	status,
	headers,
	body: null,
});
const build = (number: number, result: string | null = "FAILURE", building = false) => ({
	number,
	result,
	building,
	timestamp: at + number,
	duration: 70,
});
const job = <T extends ReturnType<typeof build>>(
	completed: T,
	last: ReturnType<typeof build> = completed,
	builds = [last, ...(completed === last ? [] : [completed])],
) => ({
	lastCompletedBuild: completed,
	lastBuild: last,
	builds,
});

function setup(
	handler: (path: string, tree: string | null, url: URL) => WorkHttpResult,
	watch: Partial<WorkJenkinsJob> = {},
) {
	const profile = workProfileSettingsSchema.parse({
		id: "profile",
		name: "Example",
		createdAt: 1,
		updatedAt: 1,
		connections: { jenkins: [{ id: "ci", baseUrl: host, username: "alice" }] },
		watch: { jenkins: { jobs: [{ id: "job", hostId: "ci", jobPath: "acme/sample", ...watch }] } },
	});
	const read = vi.fn<WorkCredentialAccess["read"]>(async () => ({ status: "found", secret }));
	const request = vi.fn<WorkHttpClient["request"]>(async (input) => {
		expect(input.method).toBe("GET");
		expect(input.headers?.Authorization).toBe(`Basic ${Buffer.from(`alice:${secret}`).toString("base64")}`);
		const url = new URL(input.url);
		expect(url.origin).toBe(new URL(host).origin);
		return url.pathname === "/jenkins/me/api/json"
			? ok({ id: "alice", fullName: "Alice" })
			: handler(url.pathname, url.searchParams.get("tree"), url);
	});
	const context: WorkSourceContext = {
		profile,
		credentials: { read },
		http: { request },
		cursor: null,
		lookbackSince: at,
		openSourceKeys: [],
		signal: new AbortController().signal,
		now: () => at + 1000,
	};
	return { context, request, read, sync: () => source.sync(context) };
}

function successful(sync: Awaited<ReturnType<typeof source.sync>>) {
	if (!sync.ok) throw Error(sync.failure.message);
	return sync.result;
}

describe("Jenkins source", () => {
	it("maps multibranch jobs to PR and Jira items, reads failure evidence only and retains a bounded plain-text tail", async () => {
		const longLine = "old ".repeat(20_000);
		const consoleBody = `${longLine}\n${Array.from({ length: 240 }, (_, index) => `line ${index}`).join("\r\n")}\n${String.fromCharCode(27)}[31mred failure${String.fromCharCode(27)}[0m\n`;
		const test = setup(
			(path, tree, url) => {
				if (path === `${jobPath}/api/json`) {
					expect(tree).toContain("jobs[name]{0,25}");
					return ok({
						jobs: [{ name: "PR-123" }, { name: "feature%2FACME-17" }, { name: "main" }, { name: "green" }],
					});
				}
				if (path === `${jobPath}/job/PR-123/api/json`) {
					return ok(
						job(
							{
								...build(4),
								actions: [{ causes: [{ userId: "ALICE" }] }, { revision: { pullHash: "a".repeat(40) } }],
							},
							build(5, null, true),
							[build(5, null, true), build(4), build(2, "UNSTABLE"), build(1, "SUCCESS")],
						),
					);
				}
				if (path === `${jobPath}/job/feature%252FACME-17/api/json`) return ok(job(build(4)));
				if (path === `${jobPath}/job/main/api/json`) return ok(job(build(4, "UNSTABLE")));
				if (path === `${jobPath}/job/green/api/json`) return ok(job(build(4, "SUCCESS")));
				if (path === `${jobPath}/job/PR-123/4/wfapi/describe`)
					return ok({
						stages: [
							{ name: "Test", status: "FAILED" },
							{ name: "Setup", status: "SUCCESS" },
						],
					});
				if (path === `${jobPath}/job/PR-123/4/testReport/api/json`) {
					expect(tree).toBe("suites[cases[className,name,status]{0,30}]{0,20}");
					return ok({
						suites: [{ cases: [{ className: "ExampleTest", name: "regression", status: "REGRESSION" }] }],
					});
				}
				if (path === `${jobPath}/job/PR-123/4/logText/progressiveText`) {
					const start = Number(url.searchParams.get("start"));
					return ok(start ? consoleBody.slice(start) : null, {
						"Content-Type": "text/plain; charset=UTF-8",
						"X-Text-Size": String(consoleBody.length),
					});
				}
				return httpError(404);
			},
			{ branches: ["main"], repository: { hostId: "git", namespace: "ACME", repo: "sample" } },
		);
		test.context.openSourceKeys = ["jenkins:ci:acme/sample:green", "jenkins:ci:acme/sample:absent"];
		expect(source.isConfigured(test.context.profile)).toBe(true);
		const result = successful(await test.sync());
		expect(result.complete).toBe(true);
		expect(result.closedKeys).toEqual(["jenkins:ci:acme/sample:green"]);
		expect(result.outOfScopeKeys).toEqual(["jenkins:ci:acme/sample:absent"]);
		expect(result.observations).toHaveLength(3);
		const [pr, branch, main] = result.observations;
		expect(pr).toMatchObject({
			sourceKey: "jenkins:ci:acme/sample:PR-123",
			groupKeys: ["pr:git:ACME/sample#123"],
			suggestedState: "needs_you",
			kind: "build_mine",
			facet: {
				source: "jenkins",
				jobPath: "acme/sample/PR-123",
				buildNumber: 4,
				prNumber: 123,
				commit: "a".repeat(40),
				failingStreak: 2,
				failures: ["ExampleTest.regression", "Test"],
			},
		});
		expect(pr?.body).not.toContain("\u001b");
		expect(pr?.body?.split("\n")).toHaveLength(200);
		expect(pr?.body?.startsWith("line 41\n")).toBe(true);
		expect(pr?.body?.endsWith("red failure")).toBe(true);
		expect(branch).toMatchObject({
			sourceKey: "jenkins:ci:acme/sample:feature/ACME-17",
			groupKeys: ["jira:ACME-17"],
			suggestedState: "watching",
			facet: { jobPath: "acme/sample/feature%2FACME-17", branch: "feature/ACME-17" },
		});
		expect(main).toMatchObject({ suggestedState: "needs_you", facet: { result: "UNSTABLE" } });
		if (!main || !branch) throw Error("Expected branch observations");
		expect(isJenkinsItemInWatch(main, test.context.profile)).toBe(true);
		test.context.profile.watch.jenkins.includeUnstable = false;
		expect(isJenkinsItemInWatch(main, test.context.profile)).toBe(false);
		const watch = test.context.profile.watch.jenkins.jobs[0];
		if (!watch) throw Error("Expected a watch");
		watch.scope = "pull_requests";
		expect(isJenkinsItemInWatch(branch, test.context.profile)).toBe(false);
		for (const observation of result.observations)
			expect(workItemFacetSchema.safeParse(observation.facet).success).toBe(true);
		const logs = test.request.mock.calls
			.map(([request]) => request)
			.filter(({ url }) => url.includes("/logText/progressiveText"));
		expect(logs.map(({ url }) => new URL(url).searchParams.get("start"))).toEqual([
			"0",
			String(consoleBody.length - 65536),
			"0",
		]);
		expect(logs.some(({ url }) => /\/green\/|\/5\/|feature%252F/.test(url))).toBe(false);
		expect(canonicalPrGroupKey(pr?.groupKeys[0] ?? "")).toBe(canonicalPrGroupKey("pr:GIT:acme/SAMPLE#123"));
		expect(test.read).toHaveBeenCalledExactlyOnceWith("jenkins:ci", { signal: test.context.signal });
	});

	it("versions attention by the streak start and failure set, not a newer failed or running build", async () => {
		let completed = build(7);
		let last = completed;
		let older = [build(6, "SUCCESS")];
		let failedStage = "Test";
		const test = setup((path) =>
			path === `${jobPath}/api/json`
				? ok(job(completed, last, [last, ...(last === completed ? [] : [completed]), ...older]))
				: path.endsWith("/wfapi/describe")
					? ok({ stages: [{ name: failedStage, status: "FAILED" }] })
					: httpError(404),
		);
		const attention = async () => successful(await test.sync()).observations[0]?.attentionVersion;
		const original = await attention();
		last = build(8, null, true);
		expect(await attention()).toBe(original);
		failedStage = "Package";
		const changed = await attention();
		expect(changed).not.toBe(original);
		older = [completed, ...older];
		completed = last = build(8);
		expect(await attention()).toBe(changed);
		older = [build(9, "SUCCESS"), completed, ...older];
		completed = last = build(10);
		expect(await attention()).not.toBe(changed);
	});

	it("resumes a wide multibranch scan without discarding observed leaves or guessing closure", async () => {
		const names = Array.from({ length: 41 }, (_, index) => ({ name: `branch-${index}` }));
		const offsets: number[] = [];
		const test = setup((path, tree) => {
			if (path === `${jobPath}/api/json`) {
				const offset = Number(/jobs\[name\]\{(\d+),/.exec(tree ?? "")?.[1]);
				offsets.push(offset);
				return ok({ jobs: names.slice(offset, offset + 25) });
			}
			if (path.endsWith("/api/json") && !path.endsWith("/testReport/api/json")) return ok(job(build(4)));
			return httpError(404);
		});
		test.context.openSourceKeys = ["jenkins:ci:acme/sample:no-longer-listed"];
		const first = successful(await test.sync());
		expect(first.complete).toBe(false);
		expect(first.cursor).not.toBeNull();
		expect(first.observations).toHaveLength(32);
		expect(test.request).toHaveBeenCalledTimes(100);
		test.context.cursor = first.cursor;
		const second = successful(await test.sync());
		expect(second.complete).toBe(true);
		expect(offsets).toEqual([0, 24, 31]);
		expect(second.observations.map(({ sourceKey }) => sourceKey)).toEqual(
			names.slice(32).map(({ name }) => `jenkins:ci:acme/sample:${name}`),
		);
		expect(first.outOfScopeKeys).toEqual([]);
		expect(second.outOfScopeKeys).toEqual(test.context.openSourceKeys);
		expect([...first.closedKeys, ...second.closedKeys]).toEqual([]);
	});

	it("resumes a failing streak longer than one check's request budget", async () => {
		const history = Array.from({ length: 3201 }, (_, index) =>
			build(3201 - index, index === 3200 ? "SUCCESS" : "FAILURE"),
		);
		const latest = history[0];
		if (!latest) throw Error("Expected a latest build");
		const offsets: number[] = [];
		const test = setup((path, tree) => {
			if (path !== `${jobPath}/api/json`) return httpError(404);
			const offset = Number(/builds\[number,result,building\]\{(\d+),/.exec(tree ?? "")?.[1]);
			offsets.push(offset);
			return offset === 0
				? ok(job(latest, latest, history.slice(0, 30)))
				: ok({ builds: history.slice(offset, offset + 30) });
		});
		const first = successful(await test.sync());
		expect(first.complete).toBe(false);
		expect(first.observations).toEqual([]);
		expect(offsets.at(-1)).toBeGreaterThan(2800);
		test.context.cursor = first.cursor;
		offsets.length = 0;
		const second = successful(await test.sync());
		expect(second.complete).toBe(true);
		expect(offsets[1]).toBeGreaterThan(2800);
		expect(second.observations[0]?.facet).toMatchObject({ failingStreak: 3200 });
	});

	it("always watches named branches and uses exact author IDs on mine-scoped jobs", async () => {
		const test = setup(
			(path, tree) => {
				if (path === `${jobPath}/api/json`)
					return ok({ jobs: ["main", "mine", "mine-too", "other"].map((name) => ({ name })) });
				if (path.endsWith("/job/main/api/json")) return ok(job(build(6)));
				if (path.endsWith("/job/mine/api/json")) {
					expect(tree).toContain("authorEmail");
					return ok(
						job({
							...build(7),
							changeSets: [{ items: [{ authorEmail: "ALICE+GIT@EXAMPLE.COM", author: { id: "unmatched" } }] }],
						}),
					);
				}
				if (path.endsWith("/job/mine-too/api/json")) return ok(job({ ...build(8), culprits: [{ id: "ALICE" }] }));
				if (path.endsWith("/job/other/api/json"))
					return ok(job({ ...build(8), culprits: [{ id: "bob", fullName: "alice" }] }));
				return httpError(404);
			},
			{ scope: "mine", branches: ["main"] },
		);
		const settings = test.context.profile.connections.jenkins.at(0);
		if (!settings) throw Error("Expected a configured controller");
		settings.commitAuthors = ["alice+git@example.com"];
		test.context.openSourceKeys = ["jenkins:ci:acme/sample:other"];
		const result = successful(await test.sync());
		expect(result.observations).toMatchObject([
			{ sourceKey: "jenkins:ci:acme/sample:main", suggestedState: "needs_you", facet: { causedByMe: false } },
			{
				sourceKey: "jenkins:ci:acme/sample:mine",
				kind: "build_mine",
				facet: { causedByMe: true, commit: null },
			},
			{ sourceKey: "jenkins:ci:acme/sample:mine-too", facet: { causedByMe: true } },
		]);
		expect(result.outOfScopeKeys).toEqual(["jenkins:ci:acme/sample:other"]);
		expect(result.closedKeys).toEqual([]);
	});

	it("returns progress and resumes at the unfinished branch when throttled or denied", async () => {
		let status = 429;
		const test = setup((path) => {
			if (path === `${jobPath}/api/json`) return ok({ jobs: [{ name: "main" }, { name: "dev" }] });
			if (path.endsWith("/job/main/api/json")) return ok(job(build(12)));
			if (path.endsWith("/job/dev/api/json"))
				return status === 200 ? ok(job(build(14))) : httpError(status, { "Retry-After": "23" });
			return httpError(404);
		});
		const partial = await test.sync();
		expect(partial).toMatchObject({
			ok: true,
			result: {
				complete: false,
				warning: expect.stringContaining("ci (rate_limited)"),
				controllerFailures: { ci: { kind: "rate_limited", retryAfterMs: 23_000 } },
				observations: [{ sourceKey: "jenkins:ci:acme/sample:main" }],
			},
		});
		// Jenkins applies the tree offset on the resumed request.
		test.request.mockImplementation(async ({ url }) => {
			const parsed = new URL(url);
			if (parsed.pathname.endsWith("/me/api/json")) return ok({ id: "alice" });
			if (parsed.pathname === `${jobPath}/api/json`) {
				expect(parsed.searchParams.get("tree")).toContain("jobs[name]{0,25}");
				return ok({ jobs: [{ name: "main" }, { name: "dev" }] });
			}
			if (parsed.pathname.endsWith("/job/dev/api/json"))
				return status === 200 ? ok(job(build(14))) : httpError(status);
			return httpError(404);
		});
		if (!partial.ok) throw Error("Expected a partial result");
		test.context.cursor = partial.result.cursor;
		const count = test.request.mock.calls.length;
		test.context.skipControllerIds = ["ci"];
		expect(successful(await test.sync())).toMatchObject({ complete: false, cursor: partial.result.cursor });
		expect(test.request).toHaveBeenCalledTimes(count);
		test.context.skipControllerIds = [];
		status = 401;
		expect(successful(await test.sync())).toMatchObject({
			complete: false,
			controllerFailures: { ci: { kind: "auth_required" } },
			warning: expect.stringContaining("ci (auth_required)"),
		});
		status = 200;
		expect(successful(await test.sync())).toMatchObject({
			complete: true,
			observations: [{ sourceKey: "jenkins:ci:acme/sample:dev" }],
		});
	});

	it.each(["missing", 401, 429] as const)(
		"continues other controllers when the first controller gets %s",
		async (problem) => {
			const test = setup(() => httpError(404));
			test.context.profile.connections.jenkins.push({
				id: "other",
				baseUrl: "https://other.example.com/jenkins",
				username: "bob",
				commitAuthors: [],
			});
			const watch = test.context.profile.watch.jenkins.jobs[0];
			if (!watch) throw Error("Expected a watch");
			test.context.profile.watch.jenkins.jobs.push({ ...watch, hostId: "other" });
			test.context.openSourceKeys = ["jenkins:ci:acme/sample:keep", "jenkins:other:acme/sample:deleted"];
			test.read.mockImplementation(async (slot) =>
				problem === "missing" && slot === "jenkins:ci" ? { status: "missing" } : { status: "found", secret },
			);
			test.request.mockImplementation(async ({ url }) => {
				const parsed = new URL(url);
				if (parsed.hostname === "ci.example.com")
					return httpError(problem === "missing" ? 500 : problem, { "Retry-After": "60" });
				if (parsed.pathname.endsWith("/me/api/json")) return ok({ id: "BOB" });
				if (parsed.pathname === `${jobPath}/api/json`) return ok({ jobs: [{ name: "main" }] });
				if (parsed.pathname.endsWith("/job/main/api/json")) return ok(job(build(12)));
				return httpError(404);
			});
			const result = successful(await test.sync());
			expect(result).toMatchObject({
				complete: false,
				warning: expect.stringContaining(
					`Jenkins controller ci (${problem === 429 ? "rate_limited" : "auth_required"})`,
				),
				observations: [{ sourceKey: "jenkins:other:acme/sample:main" }],
				outOfScopeKeys: ["jenkins:other:acme/sample:deleted"],
			});
		},
	);

	it("never infers that a branch disappeared if any branch data for the job could not be read", async () => {
		const test = setup((path) =>
			path === `${jobPath}/api/json` ? ok({ jobs: [{ name: "main" }] }) : httpError(500),
		);
		test.context.openSourceKeys = ["jenkins:ci:acme/sample:absent"];
		expect(successful(await test.sync())).toMatchObject({ complete: false, outOfScopeKeys: [] });
	});

	it("validates the Jenkins username and returns the account exposed by the controller", async () => {
		const test = setup(() => httpError(404));
		test.request.mockResolvedValueOnce(ok({ id: "ALICE" }));
		expect(await source.testConnection(test.context, "jenkins:ci")).toMatchObject({ ok: true, identity: "ALICE" });
		test.request.mockResolvedValueOnce(ok({ id: "bob" }));
		expect(await source.testConnection(test.context, "jenkins:ci")).toMatchObject({ ok: false, identity: "bob" });
	});
});
