import { expect, it } from "vitest";
import type { WorkHttpResult } from "../../../../../src/work/types.js";
import { WORK_REQUEST_BUDGET_MESSAGE } from "../../../../../src/work/work-http-admission.js";
import { bbFallback, bbPull, bbPullPath, httpError, now, page, scenario } from "./fixtures.js";

const limited: WorkHttpResult = { kind: "unreachable", notSent: true, message: WORK_REQUEST_BUDGET_MESSAGE };

it("resumes PR position across bounded scans, gives later repositories a turn, and records full coverage times", async () => {
	let requests = 0;
	const starts: string[] = [];
	const { source, context } = scenario(
		"bitbucket_server",
		(url) => {
			if (++requests > 6) return limited;
			if (requests === 1) starts.push(url.pathname.split("/").at(-2) ?? "");
			if (url.pathname === bbPullPath) return page([bbPull(3), bbPull(1), bbPull(2)]);
			if (url.pathname.endsWith("/tools/pull-requests")) return page([bbPull(1)]);
			return bbFallback(url);
		},
		{ repositories: ["widgets", "tools"] },
	);
	const previous = new Map<string, number>();
	let complete = false;
	for (let round = 0; round < 6; round++) {
		requests = 0;
		const result = await source.sync({ ...context, now: () => now + round });
		if (!result.ok) throw new Error(result.failure.message);
		if (round === 0) {
			expect(result.result).toMatchObject({
				complete: false,
				prCoverage: { checked: 0, total: 2, open: 3 },
				cursor: {
					repositories: {
						"pr:host:ACME/widgets": { resumeAfter: 1, lastFullCheckAt: null },
						"pr:host:ACME/tools": { lastFullCheckAt: null },
					},
				},
			});
		}
		for (const observation of result.result.observations)
			previous.set(observation.sourceKey, (previous.get(observation.sourceKey) ?? 0) + 1);
		context.cursor = JSON.parse(JSON.stringify(result.result.cursor));
		if (result.result.complete) {
			expect(result.result.cursor).toMatchObject({
				repositories: {
					"pr:host:ACME/widgets": { resumeAfter: null, lastFullCheckAt: now + round },
					"pr:host:ACME/tools": { lastFullCheckAt: expect.any(Number) },
				},
			});
			complete = true;
			break;
		}
	}
	expect(complete).toBe(true);
	expect(starts.slice(0, 2)).toEqual(["widgets", "tools"]);
	expect([...previous.keys()].sort()).toEqual([
		"pr:host:ACME/tools#1",
		...[1, 2, 3].map((n) => `pr:host:ACME/widgets#${n}`),
	]);
	expect(previous.get("pr:host:ACME/widgets#1")).toBe(1);
});

it("gives the next repository the first request when the budget was spent before reaching it", async () => {
	let requests = 0;
	const { source, context } = scenario("bitbucket_server", () => (++requests <= 2 ? page([]) : limited), {
		repositories: ["widgets", "tools", "examples"],
	});
	const before = await source.sync(context);
	if (!before.ok) throw new Error(before.failure.message);
	expect(before.result).toMatchObject({
		complete: false,
		cursor: { nextRepository: "pr:host:ACME/examples" },
		prCoverage: { checked: 2, total: 3, open: 0 },
	});
	requests = 0;
	expect(await source.sync({ ...context, cursor: before.result.cursor })).toMatchObject({
		ok: true,
		result: {
			complete: true,
			cursor: { repositories: { "pr:host:ACME/examples": { lastFullCheckAt: now } } },
			prCoverage: { checked: 3, total: 3, open: 0 },
		},
	});
	expect(requests).toBe(1);
});

it.each([401, 403, 429])(
	"returns HTTP %i detail cooldown with completed observations from both hosts",
	async (status) => {
		const { source, context, requests } = scenario(
			"bitbucket_server",
			(url) => {
				if (url.pathname === bbPullPath)
					return url.hostname === "bitbucket.example.com" ? page([bbPull(1), bbPull(2)]) : page([bbPull(3)]);
				if (url.pathname === `${bbPullPath}/2/merge`)
					return httpError(status, status === 429 ? { "Retry-After": "35" } : {});
				return bbFallback(url);
			},
			{ repositories: ["widgets", "skipped"] },
		);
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
		const result = await source.sync(context);
		expect(result).toMatchObject({
			ok: false,
			failure: status === 429 ? { kind: "rate_limited", retryAfterMs: 35_000 } : { kind: "auth_required" },
			partialResult: {
				complete: false,
				observations: [{ sourceKey: "pr:host:ACME/widgets#1" }, { sourceKey: "pr:other:ACME/widgets#3" }],
				cursor: {
					repositories: {
						"pr:host:ACME/widgets": { resumeAfter: 1, lastFullCheckAt: null },
						"pr:other:ACME/widgets": { lastFullCheckAt: now },
					},
				},
			},
		});
		expect(requests.some((request) => request.url.includes("/skipped/"))).toBe(false);
	},
);
