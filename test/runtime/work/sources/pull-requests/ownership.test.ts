import { describe, expect, it, vi } from "vitest";
import {
	createWorkReviewPolicy,
	type WorkGitHostConnection,
	type WorkReviewPolicy,
	type WorkTrackedRepository,
} from "../../../../../src/core/api/work.js";
import { connectHost } from "../../../../../src/work/sources/pull-requests/http.js";
import {
	type Comment,
	type PullRequest,
	pullRequestEvidence,
} from "../../../../../src/work/sources/pull-requests/model.js";
import { readOwnership } from "../../../../../src/work/sources/pull-requests/ownership.js";
import { MAX_DETAIL_PAGES } from "../../../../../src/work/sources/pull-requests/pagination.js";
import { createWorkHttpClient } from "../../../../../src/work/work-adapters.js";
import { createReadOnlyWorkHttpClient } from "../../../../../src/work/work-read-http.js";

const base = "https://code.example.test/gateway";
const repoPath = "/gateway/rest/api/1.0/projects/PUBLIC/repos/sample";
const changesPath = `${repoPath}/pull-requests/21/changes`;
const ownersPath = `${repoPath}/raw/CODEOWNERS`;
const tracked: WorkTrackedRepository = {
	hostId: "example",
	namespace: "PUBLIC",
	repo: "sample",
	projectId: null,
	autoReview: false,
};
const policy: WorkReviewPolicy = {
	...createWorkReviewPolicy(tracked.hostId),
	codeOwnersRepositories: ["public/SAMPLE"],
	codeOwnersBot: "sample-bot",
	trustCodeOwnersFallback: true,
};
const deployment: Partial<WorkReviewPolicy> = {
	deploymentRepositories: [{ repository: "public/SAMPLE", paths: ["service/app/", "manifest.yml"] }],
	deploymentAuthors: ["RELEASE-USER"],
};
const ownerFile = [
	"CODEOWNERS.source_branch_exclusion_pattern automated/*",
	'* @@"Library owners" @@"Release owners"',
	'restricted/component @@"Shipping owners"',
	"OverallCheck(2)",
].join("\n");
const header = "Code owners added as reviewers:\n";
const assignments = [
	"* Robin Sample is owner for `*` as member of Library owners, `*` as member of Release owners",
	"* Casey Sample is owner for `*` as member of Release owners",
	"* Other Sample is owner for `unrelated/path` as member of Release owners",
	"* Another Sample is owner for `*` as member of Some other team",
].join("\n");
const change = (path: string, type = "MODIFY", src?: string) => ({
	path: { toString: path },
	type,
	...(src === undefined ? {} : { srcPath: { toString: src } }),
});
const page = (values: unknown[], start: number, next?: number) =>
	Response.json({ values, start, isLastPage: next === undefined, nextPageStart: next });

function report(comment: Partial<Comment> = {}): Comment {
	return {
		id: "1",
		parentId: null,
		author: "SAMPLE-BOT",
		displayName: null,
		bot: false,
		text: header + assignments,
		at: 1,
		updatedAt: 1,
		resolved: false,
		deleted: false,
		...comment,
	};
}

async function setup(
	options: {
		settings?: Partial<WorkReviewPolicy>;
		changes?: (start: number) => Response;
		owners?: () => Response;
		pr?: Partial<PullRequest>;
		provider?: WorkGitHostConnection["provider"];
	} = {},
) {
	const fetcher = vi.fn<typeof fetch>(async (input) => {
		const url = new URL(String(input));
		if (url.pathname === changesPath) {
			const start = Number(url.searchParams.get("start"));
			return options.changes?.(start) ?? page([change("service/app/config.yml")], start);
		}
		if (url.pathname === ownersPath) return options.owners?.() ?? new Response(ownerFile);
		throw new Error("Unexpected request in synthetic test");
	});
	const connection = await connectHost(
		{ id: tracked.hostId, provider: options.provider ?? "bitbucket_server", baseUrl: base, username: "reader" },
		{
			credentials: { read: async () => ({ status: "found", secret: "synthetic-token" }) },
			http: createReadOnlyWorkHttpClient(createWorkHttpClient(fetcher)),
			signal: new AbortController().signal,
			now: () => 0,
		},
	);
	if (!connection.ok) throw new Error(connection.failure.message);
	const host = connection.value;
	const evidence = pullRequestEvidence(
		{
			number: 21,
			title: "Sample PR",
			body: null,
			draft: false,
			state: "open",
			author: "release-user",
			authorDisplayName: null,
			head: "01234567",
			sourceBranch: "not-used",
			targetBranch: "also-not-used",
			sourceRef: "refs/heads/update/settings",
			targetRef: "refs/heads/release/sample",
			updatedAt: 1,
			changedLines: null,
			...options.pr,
		},
		[
			{ username: "robin", displayName: "Robin Sample", status: "approved" },
			{ username: "casey", displayName: "Casey Sample", status: "approved" },
		],
	);
	evidence.comments = [report()];
	return {
		evidence,
		fetcher,
		check: (fallback = true) => readOwnership(host, tracked, evidence, { ...policy, ...options.settings }, fallback),
	};
}

const noProof = { verification: null, approval: null };

describe("deployment ownership", () => {
	it("requires a verified author and path settings before making a read", async () => {
		const wrongAuthor = await setup({ settings: deployment, pr: { author: "other-user" } });
		expect(await wrongAuthor.check(false)).toMatchObject({
			approval: null,
			verification: expect.stringContaining("author"),
		});
		expect(wrongAuthor.fetcher).not.toHaveBeenCalled();
		const noPaths = await setup({
			settings: { ...deployment, deploymentRepositories: [{ repository: "PUBLIC/sample", paths: [] }] },
		});
		expect(await noPaths.check(false)).toMatchObject({
			approval: null,
			verification: expect.stringContaining("No verified paths"),
		});
		expect(noPaths.fetcher).not.toHaveBeenCalled();
	});

	it("uses every changed path and shares one pagination sequence with target ownership", async () => {
		const { fetcher, check } = await setup({
			settings: deployment,
			changes: (start) =>
				start === 0
					? page([change("manifest.yml")], start, 29)
					: page([change("service/app/new.yml", "MOVE", "service/app/old.yml")], start),
		});
		expect(await check()).toEqual({ verification: null, approval: "satisfied" });
		expect(fetcher.mock.calls.map(([input]) => String(input))).toEqual([
			`https://code.example.test${changesPath}?limit=100&start=0`,
			`https://code.example.test${changesPath}?limit=100&start=29`,
			`https://code.example.test${ownersPath}?at=refs%2Fheads%2Frelease%2Fsample`,
		]);
		const rawRequest = fetcher.mock.calls[2]?.[1];
		expect(rawRequest).toMatchObject({ method: "GET", redirect: "manual" });
		expect(new Headers(rawRequest?.headers).get("accept")).toBe("*/*");
	});

	it.each([
		change("Service/app/config.yml"),
		change("service/application/file.yml"),
		change("manifest.yml.backup"),
		change("service/app/new.yml", "MOVE", "shared/old.yml"),
		change("service/app/new.yml", "RENAME", "shared/old.yml"),
		change("service/app/new.yml", "COPY", "shared/old.yml"),
		change("service/app/new.yml", "MODIFY", "shared/old.yml"),
	])("rejects a path outside the exact case-sensitive file/directory scope: %o", async (outside) => {
		const { check, fetcher, evidence } = await setup({
			settings: deployment,
			changes: (start) => (start === 0 ? page([change("manifest.yml")], start, 42) : page([outside], start)),
		});
		expect(await check(false)).toMatchObject({ approval: null, verification: expect.stringContaining("outside") });
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(evidence.failures).toEqual([]);
	});

	it.each([
		{ values: [] },
		{ values: [change("service/app/new.yml", "COPY")] },
		{ values: [change("service/app/../outside.yml")] },
		{ values: [change("service/app/config.yml", "UNKNOWN")] },
		{ values: [change("service/app/config.yml"), change("service/app/config.yml")] },
	])("does not accept malformed changed-file evidence: %o", async ({ values }) => {
		const { check, evidence } = await setup({ settings: deployment, changes: (start) => page(values, start) });
		expect(await check(false)).toEqual({
			approval: null,
			verification: "Could not verify all changed paths for this pull request.",
		});
		expect(evidence.failures).toMatchObject([{ kind: "error" }]);
	});

	it.each([{ truncated: true }, { isTruncated: true }, { size: 2 }])(
		"rejects a last page that advertises incomplete evidence: %o",
		async (metadata) => {
			const { check, evidence } = await setup({
				settings: deployment,
				changes: (start) =>
					Response.json({ values: [change("manifest.yml")], start, isLastPage: true, ...metadata }),
			});
			expect(await check()).toMatchObject({
				approval: null,
				verification: expect.stringContaining("all changed paths"),
			});
			expect(evidence.failures).toMatchObject([{ kind: "error" }]);
		},
	);

	it("rejects a plausible prefix of the changes when pagination does not end", async () => {
		const { check, fetcher, evidence } = await setup({
			settings: deployment,
			changes: (start) => page([change(`service/app/${start}.yml`)], start, start + 5),
		});
		expect(await check()).toMatchObject({
			approval: null,
			verification: expect.stringContaining("all changed paths"),
		});
		expect(fetcher).toHaveBeenCalledTimes(MAX_DETAIL_PAGES);
		expect(evidence.failures).toMatchObject([{ kind: "error", message: expect.stringContaining("safety limit") }]);
	});
});

describe("overlapping deployment and CODEOWNERS policies", () => {
	it.each([
		{ settings: deployment, pr: { author: "other-user" } },
		{ settings: { ...deployment, deploymentRepositories: [{ repository: "PUBLIC/sample", paths: [] }] } },
		{
			settings: deployment,
			changes: (start: number) => page([change("service/app/new.yml", "COPY", "shared/old.yml")], start),
		},
	])("excludes proven satisfaction before deployment uncertainty: %o", async (options) => {
		const { check, fetcher } = await setup(options);
		expect(await check()).toEqual({ approval: "satisfied", verification: null });
		expect(fetcher.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([changesPath, ownersPath]);
	});

	it("does not read fallback proof if satisfaction would not exclude a deployment with an unverified author", async () => {
		const { check, fetcher } = await setup({
			settings: { ...deployment, excludeSatisfied: false },
			pr: { author: "other-user" },
		});
		expect(await check()).toMatchObject({ approval: null, verification: expect.stringContaining("author") });
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("does not read fallback proof if satisfaction would not exclude a deployment with out-of-scope paths", async () => {
		const { check, fetcher } = await setup({
			settings: { ...deployment, excludeSatisfied: false },
			changes: (start) => page([change("shared/settings.yml")], start),
		});
		expect(await check()).toMatchObject({ approval: null, verification: expect.stringContaining("outside") });
		expect(fetcher.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([changesPath]);
	});

	it("reports satisfaction without excluding when deployment proof is complete and the policy keeps satisfied PRs", async () => {
		const { check } = await setup({ settings: { ...deployment, excludeSatisfied: false } });
		expect(await check()).toEqual({ approval: "satisfied", verification: null });
	});

	it.each([
		{ pr: { targetRef: undefined } },
		{ settings: { codeOwnersBot: "" } },
		{ settings: { trustCodeOwnersFallback: false } },
		{ comments: [report({ author: "untrusted-user" })] },
		{ unverified: ["casey"] },
		{ ambiguousOwner: true },
	])(
		"does not read changed files when deployment is already blocked and proof is unavailable: %o",
		async ({ comments, unverified, pr, settings, ambiguousOwner }) => {
			const { check, fetcher, evidence } = await setup({
				settings: { ...deployment, ...settings },
				pr: { author: "other-user", ...pr },
			});
			if (comments) evidence.comments = comments;
			if (unverified) evidence.unverifiedApprovals = unverified;
			if (ambiguousOwner)
				evidence.reviewers.push({ username: "another-casey", displayName: "Casey Sample", status: "unapproved" });
			expect(await check()).toMatchObject({ approval: null, verification: expect.stringContaining("author") });
			expect(fetcher).not.toHaveBeenCalled();
		},
	);

	it.each([
		{ policyText: ownerFile.replace("OverallCheck(2)", "OverallCheck(3)") },
		{ policyText: `${ownerFile}\nAllGroupsCheck(1)` },
	])("keeps deployment uncertainty when read policy cannot prove satisfaction: %o", async ({ policyText }) => {
		const { check, fetcher } = await setup({
			settings: deployment,
			changes: (start) => page([change("shared/settings.yml")], start),
			owners: () => new Response(policyText),
		});
		expect(await check()).toMatchObject({ approval: null, verification: expect.stringContaining("outside") });
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it("cannot bypass deployment requirements when changed-file coverage fails", async () => {
		const { check, fetcher, evidence } = await setup({
			settings: deployment,
			pr: { author: "other-user" },
			changes: (start) =>
				start === 0 ? page([change("manifest.yml")], start, 42) : new Response(null, { status: 502 }),
		});
		expect(await check()).toMatchObject({ approval: null, verification: expect.stringContaining("author") });
		expect(fetcher.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([changesPath, changesPath]);
		expect(evidence.failures).toMatchObject([{ kind: "error", message: expect.stringContaining("HTTP 502") }]);
	});
});

describe("CODEOWNERS conflict evidence", () => {
	it("does not read a fallback when disabled, unconfigured, or for a different host", async () => {
		const disabled = await setup();
		expect(await disabled.check(false)).toEqual(noProof);
		expect(disabled.fetcher).not.toHaveBeenCalled();
		for (const options of [
			{ codeOwnersBot: "" },
			{ codeOwnersRepositories: ["public/another"] },
			{ hostId: "different-host" },
		]) {
			const { check, fetcher } = await setup({ settings: options });
			expect(await check()).toEqual(noProof);
			expect(fetcher).not.toHaveBeenCalled();
		}
		const github = await setup({ provider: "github", settings: deployment });
		expect(await github.check()).toEqual(noProof);
		expect(github.fetcher).not.toHaveBeenCalled();
	});

	it.each([
		{ targetRef: undefined, targetBranch: "main" },
		{ targetRef: "refs/tags/release" },
		{ targetRef: "refs/heads/../../policy" },
		{ targetRef: "refs/heads/main\n" },
		{ sourceRef: "refs/heads/topic//sub" },
	])("requires trusted branch ref IDs, not display names or arbitrary refs: %o", async (pr) => {
		const { check, fetcher } = await setup({ pr });
		expect(await check()).toMatchObject({ approval: null, verification: expect.stringContaining("branch refs") });
		expect(fetcher).not.toHaveBeenCalled();
	});

	it.each([
		{ reason: "unsupported", owners: () => new Response(`${ownerFile}\nAllGroupsCheck(1)`) },
		{ reason: "minimum", owners: () => new Response(ownerFile.replace("OverallCheck(2)", "OverallCheck(1)")) },
		{
			reason: "path-specific",
			changes: (start: number) => page([change("service/other", "RENAME", "restricted/component/path")], start),
		},
		{
			reason: "changes CODEOWNERS",
			changes: (start: number) => page([change("elsewhere/file", "MOVE", "CODEOWNERS")], start),
		},
		{ reason: "source branch", pr: { sourceRef: "refs/heads/automated/scheduled" } },
	])("fails closed for a rule it cannot safely use: $reason", async ({ reason, ...options }) => {
		const { check, evidence } = await setup(options);
		expect(await check()).toMatchObject({ approval: null, verification: expect.stringContaining(reason) });
		expect(evidence.failures).toEqual([]);
	});

	it("reports rate limits and unreadable raw policy without exposing response bodies", async () => {
		const limited = await setup({
			owners: () => new Response("private contents", { status: 429, headers: { "retry-after": "30" } }),
		});
		expect(await limited.check()).toEqual({
			approval: null,
			verification: "Could not read CODEOWNERS on the target branch.",
		});
		expect(limited.evidence.failures).toEqual([
			{ kind: "rate_limited", message: "Git host rate limit reached.", retryAfterMs: 30_000 },
		]);
		const nonText = await setup({ owners: () => Response.json({ secret: "provider text" }) });
		expect(await nonText.check()).toMatchObject({
			approval: null,
			verification: expect.stringContaining("Could not read"),
		});
		expect(nonText.evidence.failures).toMatchObject([
			{ kind: "error", message: expect.stringContaining("readable CODEOWNERS") },
		]);
	});

	it("uses the newest exact bot report by creation time and numeric ID; stale or out-of-group reviewers don't count", async () => {
		const { check, evidence } = await setup();
		evidence.comments = [
			report({ id: "2", at: 2, updatedAt: 30 }),
			report({ id: "10", at: 2, text: header + assignments.replace("Casey Sample", "Other Reviewer") }),
			report({ id: "20", at: 3, author: "untrusted-user", displayName: policy.codeOwnersBot }),
		];
		evidence.reviewers.push(
			{ username: "other-sample", displayName: "Other Sample", status: "approved" },
			{ username: "another-sample", displayName: "Another Sample", status: "approved" },
			{ username: "other-reviewer", displayName: "Other Reviewer", status: "unapproved" },
		);
		expect(await check()).toEqual({ verification: null, approval: "needed" });
	});

	it.each([
		report({ author: "other-user" }),
		report({ parentId: "1" }),
		report({ deleted: true }),
		report({ text: `${header}* Robin Sample is owner for \`*\` as member of Library owners Junior` }),
		report({ text: `${header}ambiguous syntax` }),
	])(
		"does not infer eligibility or satisfaction from missing, deleted or inexact report evidence: %o",
		async (entry) => {
			const { check, evidence } = await setup();
			evidence.comments = [entry];
			expect(await check()).toMatchObject({ approval: null, verification: expect.stringContaining("report") });
		},
	);

	it("does not resurrect an older valid report after a newer report fails verification", async () => {
		const { check, evidence } = await setup();
		evidence.comments.push(report({ id: "2", at: 2, text: `${header}unsupported row` }));
		expect(await check()).toMatchObject({ approval: null, verification: expect.stringContaining("unsupported") });
	});

	it("never treats an approval without commit proof as current, and verifies when it could change the decision", async () => {
		const { check, evidence } = await setup();
		evidence.unverifiedApprovals = ["CASEY"];
		expect(await check()).toMatchObject({ approval: null, verification: expect.stringContaining("current commit") });
		evidence.unverifiedApprovals = ["unrelated"];
		expect(await check()).toEqual({ verification: null, approval: "satisfied" });
	});

	it("does not guess which reviewer a repeated exact display name represents", async () => {
		const { check, evidence } = await setup();
		evidence.reviewers.push({ username: "second-casey", displayName: "Casey Sample", status: "unapproved" });
		expect(await check()).toMatchObject({ approval: null, verification: expect.stringContaining("ambiguous") });
	});
});
