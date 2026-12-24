// @vitest-environment node

import { createWorkReviewPolicy, workProfileSettingsSchema } from "@runtime-contract";
import { describe, expect, it } from "vitest";
import { pruneReviewPolicies } from "./review-policy-form";
import { getConnectionKey, getCredentialScope, validateWorkProfile } from "./work-profile-form";

const profile = workProfileSettingsSchema.parse({
	id: "acme",
	name: "ACME",
	createdAt: 1,
	updatedAt: 1,
	connections: { gitHosts: [{ id: "git", provider: "github", baseUrl: "https://example.com", username: "alice" }] },
});

describe("Work profile form", () => {
	it("prevents credentials embedded in a connection URL from being saved or echoed", () => {
		const draft = structuredClone(profile);
		draft.connections.gitHosts[0]!.baseUrl = "https://alice:secret@example.com";
		const result = validateWorkProfile(draft);
		expect(result).toEqual({ error: expect.stringContaining("Git host 1: enter an HTTPS URL") });
		expect(JSON.stringify(result)).not.toContain("alice:secret");
	});

	it("doesn't warn about deleting a token on account-only updates or URL normalization", () => {
		const draft = structuredClone(profile);
		const host = draft.connections.gitHosts[0]!;
		host.baseUrl += "/";
		host.username = "bob";
		expect(getCredentialScope(draft.connections, "git_host:git")).toBe(
			getCredentialScope(profile.connections, "git_host:git"),
		);
		expect(getConnectionKey(draft.connections, "git_host:git")).not.toBe(
			getConnectionKey(profile.connections, "git_host:git"),
		);
		host.provider = "bitbucket_server";
		expect(getCredentialScope(draft.connections, "git_host:git")).not.toBe(
			getCredentialScope(profile.connections, "git_host:git"),
		);
	});

	it("validates new connection URLs and normalizes lists before a profile save", () => {
		const draft = workProfileSettingsSchema.parse({
			...profile,
			connections: {
				...profile.connections,
				jenkins: [{ id: "ci", baseUrl: "https://ci.example.com", username: "alice" }],
				pagerduty: {
					apiBaseUrl: "https://api.example.com",
					webUrl: "https://alerts.example.com/?token=secret",
					email: "alice@example.com",
				},
				datadog: { site: "datadoghq.com" },
				outlook: { tenantId: "example.com", clientId: "acme" },
			},
			watch: {
				jenkins: { jobs: [{ id: "job", hostId: "ci", jobPath: "team/service", branches: ["main", " main", ""] }] },
				outlook: {
					mailRules: [
						{
							id: "mail",
							name: "Release",
							fromContains: [" alice@example.com ", ""],
							subjectContains: [" Rollout "],
						},
					],
				},
			},
		});
		expect(validateWorkProfile(draft)).toEqual({
			error: expect.stringContaining("PagerDuty web: enter an HTTPS URL"),
		});
		if (draft.connections.pagerduty) draft.connections.pagerduty.webUrl = "https://alerts.example.com";
		const result = validateWorkProfile(draft);
		expect(result).toMatchObject({
			profile: {
				watch: {
					jenkins: { jobs: [{ branches: ["main"] }] },
					outlook: { mailRules: [{ fromContains: ["alice@example.com"], subjectContains: ["Rollout"] }] },
				},
			},
		});
	});

	it("round-trips all review policy fields for an unsaved Bitbucket host", () => {
		const draft = structuredClone(profile);
		draft.connections.gitHosts.push({
			id: "draft-bitbucket",
			provider: "bitbucket_server",
			baseUrl: "https://code.example.com",
			username: "alice",
		});
		const policy = {
			...createWorkReviewPolicy("draft-bitbucket"),
			mode: "assigned" as const,
			excludeDrafts: false,
			terms: [{ term: " sample ", match: "word" as const, exceptRepositories: [" Test/demo ", ""] }],
			deploymentRepositories: [{ repository: " Test/ops ", paths: ["", " Services/API/ ", "Services/Foo,Bar"] }],
			deploymentAuthors: [" release-bot ", ""],
			codeOwnersRepositories: [" Test/demo ", ""],
			codeOwnersBot: " group-bot ",
		};
		draft.watch.pullRequests.reviewPolicies = [policy];
		expect(validateWorkProfile(draft)).toMatchObject({
			profile: {
				watch: {
					pullRequests: {
						reviewPolicies: [
							{
								...policy,
								terms: [{ term: "sample", match: "word", exceptRepositories: ["Test/demo"] }],
								deploymentRepositories: [
									{ repository: "Test/ops", paths: ["Services/API/", "Services/Foo,Bar"] },
								],
								deploymentAuthors: ["release-bot"],
								codeOwnersRepositories: ["Test/demo"],
								codeOwnersBot: "group-bot",
							},
						],
					},
				},
			},
		});
		expect(draft.watch.pullRequests.reviewPolicies[0]).toEqual(policy);
	});

	it("requires distinct review policies attached to configured Bitbucket hosts", () => {
		const draft = structuredClone(profile);
		const policy = createWorkReviewPolicy("git");
		draft.watch.pullRequests.reviewPolicies = [policy];
		expect(validateWorkProfile(draft)).toEqual({ error: expect.stringContaining("configured Bitbucket host") });
		draft.connections.gitHosts[0]!.provider = "bitbucket_server";
		draft.watch.pullRequests.reviewPolicies.push(policy);
		expect(validateWorkProfile(draft)).toEqual({ error: expect.stringContaining("only one review policy") });
	});

	it("keeps policies on same-ID host edits but drops them when the host disappears or switches providers", () => {
		const draft = structuredClone(profile);
		const host = draft.connections.gitHosts[0]!;
		host.provider = "bitbucket_server";
		const other = { ...host, id: "other-host", baseUrl: "https://other.example.com" };
		draft.connections.gitHosts.push(other);
		const pullRequests = draft.watch.pullRequests;
		pullRequests.reviewPolicies = [createWorkReviewPolicy(host.id), createWorkReviewPolicy(other.id)];
		host.baseUrl = "https://code.example.com";
		host.username = "bob";
		expect(pruneReviewPolicies(pullRequests, draft.connections.gitHosts)).toBe(pullRequests);
		const retained = [createWorkReviewPolicy(other.id)];
		expect(pruneReviewPolicies(pullRequests, [other]).reviewPolicies).toEqual(retained);
		expect(pruneReviewPolicies(pullRequests, [{ ...host, provider: "github" }, other]).reviewPolicies).toEqual(
			retained,
		);
		expect(pruneReviewPolicies(pullRequests, []).reviewPolicies).toBeUndefined();
		expect(pullRequests.reviewPolicies).toHaveLength(2);
	});

	it("gives actionable errors for invalid PR policy fields", () => {
		const draft = structuredClone(profile);
		draft.connections.gitHosts[0]!.provider = "bitbucket_server";
		const policy = createWorkReviewPolicy("git");
		draft.watch.pullRequests.reviewPolicies = [policy];
		policy.terms = [{ term: "example", match: "word", exceptRepositories: ["https://example.com/Test/demo"] }];
		expect(validateWorkProfile(draft)).toEqual({ error: expect.stringContaining("Term 1: repository exceptions") });
		policy.terms = [];
		policy.deploymentRepositories = [{ repository: "Test/ops", paths: ["services/*"] }];
		expect(validateWorkProfile(draft)).toEqual({ error: expect.stringContaining("Deployment repository 1: paths") });
		policy.deploymentRepositories = [];
		policy.deploymentAuthors = Array.from({ length: 201 }, (_entry, index) => `user-${index}`);
		expect(validateWorkProfile(draft)).toEqual({ error: expect.stringContaining("Deployment authors") });
	});

	it("requires configured hosts for tracked repositories and actionable Jira board settings", () => {
		const draft = structuredClone(profile);
		draft.watch.pullRequests.repositories = [
			{ hostId: "missing", namespace: "ACME", repo: "demo", projectId: null, autoReview: false },
		];
		expect(validateWorkProfile(draft)).toEqual({ error: expect.stringContaining("choose a configured Git host") });
		draft.watch.pullRequests.repositories = [];
		draft.watch.jira.boards = [{ id: "board", name: "Work board", kind: "filter", boardId: null, jql: null }];
		expect(validateWorkProfile(draft)).toEqual({ error: expect.stringContaining("enter a JQL query") });
	});
});
