// @vitest-environment node
import {
	createWorkReviewPolicy,
	type WorkGitHostConnection,
	type WorkTrackedRepository,
	workWatchSchema,
} from "@runtime-contract";
import { describe, expect, it, vi } from "vitest";
import { readReviewPolicyImport } from "./review-policy-import";

const host: WorkGitHostConnection = {
	id: "server",
	provider: "bitbucket_server",
	baseUrl: "https://git.example.test",
	username: "existing-user",
};
const emptyWatch = workWatchSchema.parse({}).pullRequests;
const scope = (text: string) => new File([text], "repositories.md");
const settings = (value: unknown) => new File([JSON.stringify(value)], "settings.json");
const repository = (repo: string, patch?: Partial<WorkTrackedRepository>): WorkTrackedRepository => ({
	hostId: host.id,
	namespace: "TEAM",
	repo,
	projectId: null,
	autoReview: false,
	...patch,
});
const oneRepo = scope("- [x] `TEAM/alpha`");

describe("dashboard review policy import", () => {
	it("updates only the selected host's scope while preserving policies, spelling, links and opt-ins", async () => {
		const keep = repository("Alpha", { projectId: "board", autoReview: true });
		const remove = repository("beta");
		const otherHost = repository("beta", { hostId: "other", autoReview: true });
		const keepPolicy = { ...createWorkReviewPolicy("other"), mode: "assigned" as const };
		const currentPolicy = {
			...createWorkReviewPolicy(host.id),
			mode: "assigned" as const,
			codeOwnersRepositories: ["TEAM/alpha"],
			codeOwnersBot: "existing-bot",
			trustCodeOwnersFallback: true,
		};
		const watch = {
			...emptyWatch,
			includeDrafts: true,
			autoReviewAuthors: ["review-contact"],
			repositories: [keep, remove, otherHost],
			reviewPolicies: [currentPolicy, keepPolicy],
		};
		const result = await readReviewPolicyImport(
			host,
			watch,
			scope(
				[
					"\uFEFF# Repository scope",
					"## Checked",
					"- [ ] `TEAM/beta`",
					"## Not checked",
					"- [x] `team/ALPHA` — Preserve the existing project link.",
					"- [X] `TEAM/gamma`",
					"```md",
					"- [x] `TEAM/example-syntax`",
					"```",
				].join("\r\n"),
			),
			null,
		);
		expect(result).toMatchObject({
			added: [repository("gamma")],
			kept: [keep],
			removed: [remove],
			policyChange: "keep",
			warnings: [expect.stringContaining("the current review policy stays as is")],
		});
		expect(result.value).toEqual({ ...watch, repositories: [otherHost, keep, repository("gamma")] });
		expect(result.value.reviewPolicies).toBe(watch.reviewPolicies);
		expect(result.policy).toBe(currentPolicy);
		expect(result.kept[0]).toBe(keep);
		expect(watch.repositories).toEqual([keep, remove, otherHost]);
	});

	it("maps the import-copy extensions but does not transfer host identity or trust when replacing a policy", async () => {
		const previous = { ...createWorkReviewPolicy(host.id), trustCodeOwnersFallback: true };
		const result = await readReviewPolicyImport(
			host,
			{ ...emptyWatch, reviewPolicies: [previous] },
			oneRepo,
			settings({
				username: "not-the-host-username",
				excludeOwn: false,
				excludeDrafts: false,
				excludeApproved: false,
				excludeSatisfied: false,
				excludeDNM: false,
				excludeUnanswered: true,
				excludedTerms: ["multi", "pair", "docs"],
				compoundTerms: ["PAIR", "multi"],
				singlesRepos: ["TEAM/alpha"],
				deploymentRepos: ["OPS/rollout", "OPS/pipeline"],
				servicePaths: { "ops/ROLLOUT": ["Services/Foo", "Services/foo"], "OPS/unlisted": ["service"] },
				mmAuthors: ["trusted-member"],
				codeOwnersRepositories: ["TEAM/alpha"],
				codeOwnersBot: "review-helper",
			}),
		);
		expect(result.policyChange).toBe("replace");
		expect(result.legacySinglesRepositories).toBeNull();
		expect(result.policy).toEqual({
			...createWorkReviewPolicy(host.id),
			mode: "eligible",
			excludeOwn: false,
			excludeDrafts: false,
			excludeApproved: false,
			excludeSatisfied: false,
			excludeDoNotMerge: false,
			terms: [
				{ term: "multi", match: "substring", exceptRepositories: ["TEAM/alpha"] },
				{ term: "pair", match: "substring", exceptRepositories: ["TEAM/alpha"] },
				{ term: "docs", match: "word", exceptRepositories: [] },
			],
			deploymentRepositories: [
				{ repository: "OPS/rollout", paths: ["Services/Foo", "Services/foo"] },
				{ repository: "OPS/pipeline", paths: [] },
			],
			deploymentAuthors: ["trusted-member"],
			codeOwnersRepositories: ["TEAM/alpha"],
			codeOwnersBot: "review-helper",
		});
		expect(result.policy.trustCodeOwnersFallback).not.toBe(true);
		expect(result.warnings).toEqual([expect.stringContaining("not listed in deploymentRepos")]);
		expect(JSON.stringify(result.value)).not.toMatch(/not-the-host-username|excludeUnanswered/);
		expect(host.username).toBe("existing-user");
		expect(workWatchSchema.parse({ pullRequests: result.value }).pullRequests).toEqual(result.value);
	});

	it("uses neutral defaults when no policy or settings file exists", async () => {
		const result = await readReviewPolicyImport(host, emptyWatch, oneRepo, null);
		expect(result.policyChange).toBe("add");
		expect(result.policy).toEqual(createWorkReviewPolicy(host.id));
		expect(result.warnings).toEqual([expect.stringContaining("neutral policy defaults")]);
	});

	it("warns about omitted dashboard defaults and allows an intentionally empty checked scope", async () => {
		const result = await readReviewPolicyImport(
			host,
			{ ...emptyWatch, repositories: [repository("alpha")] },
			scope("- [ ] `TEAM/alpha`"),
			settings({ excludedTerms: ["component"], singlesRepos: ["TEAM/alpha"] }),
		);
		expect(result.value.repositories).toEqual([]);
		expect(result.policy.terms).toEqual([{ term: "component", match: "word", exceptRepositories: [] }]);
		expect(result.legacySinglesRepositories).toEqual(["TEAM/alpha"]);
		expect(result.warnings).toEqual([expect.stringContaining("not the dashboard’s built-in defaults")]);
		expect(result.warnings[0]).toContain("deploymentRepos");
		expect(result.policy.codeOwnersBot).toBe("");
	});

	it.each([
		["# Only a heading", /No repository switches/],
		["- [x] `TEAM/alpha`\n- [ ] `team/ALPHA`", /line 2: this repository appears more than once/],
		["- [x] `TEAM/alpha`\n- [x] `TEAM/..`", /line 2: use a valid/],
		["- [x] `TEAM/alpha`\n- [x] bad-row", /line 2: use a checkbox/],
		[Array.from({ length: 201 }, (_, index) => `- [ ] \`TEAM/repo-${index}\``).join("\n"), /200 switches/],
	])("rejects an invalid scope without silently shrinking it (%#)", async (text, error) => {
		await expect(readReviewPolicyImport(host, emptyWatch, scope(text), null)).rejects.toThrow(error);
	});

	it.each([
		['{"excludeOwn":false,"excludeOwn":true}', /duplicate JSON property/],
		['{"servicePaths":{"TEAM/repo":[],"TEAM/re\\u0070o":[]}}', /duplicate JSON property/],
		['{"servicePaths":{"TEAM/repo":[],"team/Repo":[]}}', /lists a repository more than once/],
		['{"servicePaths":{"TEAM/repo":["services/*"]}}', /servicePaths/],
		['{"servicePaths":{"TEAM/repo":["services/../other"]}}', /servicePaths/],
		['{"mmAuthors":["one","ONE"]}', /mmAuthors/],
		['{"excludedTerms":["same","Same"]}', /excludedTerms/],
		['{"compoundTerms":["not-listed"]}', /must also be listed/],
		['{"excludeDrafts":"false"}', /excludeDrafts/],
		['{"codeOwnersBot":"not a username"}', /codeOwnersBot/],
		['{"trustCodeOwnersFallback":true}', /Confirm Code Owners fallback separately/],
		['{"unexpectedCredential":"do-not-echo"}', /supported settings fields/],
		["[1, 2]", /supported settings fields/],
		['{"username":"do-not-echo",', /valid JSON object/],
		[JSON.stringify({ excludedTerms: Array.from({ length: 101 }, (_, index) => `term-${index}`) }), /excludedTerms/],
	])("rejects invalid settings without echoing raw content or names (%#)", async (text, error) => {
		await expect(
			readReviewPolicyImport(host, emptyWatch, oneRepo, new File([text], "settings.json")),
		).rejects.toThrow(error);
	});

	it("rejects oversized files before reading, and rejects invalid UTF-8", async () => {
		const oversized = new File([new Uint8Array(256 * 1024 + 1)], "too-big.json");
		const read = vi.spyOn(oversized, "arrayBuffer");
		await expect(readReviewPolicyImport(host, emptyWatch, oneRepo, oversized)).rejects.toThrow(/256 KB/);
		expect(read).not.toHaveBeenCalled();
		await expect(
			readReviewPolicyImport(host, emptyWatch, new File([new Uint8Array([0xff])], "invalid.md"), null),
		).rejects.toThrow(/UTF-8/);
	});

	it("rejects previews that would exceed the profile's repository limit or ambiguously preserve duplicate rows", async () => {
		const full = Array.from({ length: 200 }, (_, index) => repository(`other-${index}`, { hostId: "other" }));
		await expect(readReviewPolicyImport(host, { ...emptyWatch, repositories: full }, oneRepo, null)).rejects.toThrow(
			/across all hosts/,
		);
		const duplicate = [repository("alpha"), repository("Alpha", { projectId: "other-board", autoReview: true })];
		await expect(
			readReviewPolicyImport(host, { ...emptyWatch, repositories: duplicate }, oneRepo, null),
		).rejects.toThrow(/matches multiple rows/);
	});

	it("does not read files for unsupported hosts", async () => {
		const read = vi.spyOn(oneRepo, "arrayBuffer");
		await expect(readReviewPolicyImport({ ...host, provider: "github" }, emptyWatch, oneRepo, null)).rejects.toThrow(
			/only.*Bitbucket/,
		);
		expect(read).not.toHaveBeenCalled();
		read.mockRestore();
	});
});
