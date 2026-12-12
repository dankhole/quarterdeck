// @vitest-environment node

import { workProfileSettingsSchema } from "@runtime-contract";
import { describe, expect, it } from "vitest";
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
