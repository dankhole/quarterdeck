// @vitest-environment node
import { createWorkReviewPolicy } from "@runtime-contract";
import { describe, expect, it } from "vitest";
import { readWorkProfileTemplate } from "./profile-template-file";

const fixture = {
	format: "quarterdeck-work-profile-template",
	version: 1,
	name: "ACME",
	settings: {
		connections: {
			gitHosts: [
				{
					id: "git",
					provider: "github",
					baseUrl: "https://git.example.com",
					username: "alice",
					secret: "local-secret",
				},
			],
			jira: { baseUrl: "https://jira.example.com", authKind: "cloud_basic", email: "alice@example.com" },
			slack: { workspaceUrl: "https://example.slack.com", userId: "U1", userGroupIds: ["S2"] },
			jenkins: [
				{
					id: "jenkins",
					baseUrl: "https://jenkins.example.com",
					username: "alice",
					commitAuthors: ["alice@example.com"],
					secret: "local-secret",
				},
			],
			pagerduty: {
				apiBaseUrl: "https://alert-api.example.com",
				webUrl: "https://alerts.example.com",
				email: "alice@example.com",
			},
			outlook: {
				tenantId: "example.com",
				clientId: "acme-outlook",
				account: "alice@example.com",
				verifiedAccountId: "example-graph-user-id",
				secret: "local-secret",
			},
		},
		ai: {
			features: { pr_review: { mode: "automatic" }, meeting_prep: { mode: "automatic" } },
			applyTriageAutomatically: true,
			rerunReviewOnNewCommit: true,
		},
		watch: {
			pullRequests: {
				reviewPolicies: [
					{ ...createWorkReviewPolicy("git"), deploymentAuthors: ["alice"], codeOwnersBot: "alice" },
				],
				repositories: [{ hostId: "git", namespace: "ACME", repo: "demo", projectId: "private-project" }],
			},
			jira: { routes: [{ jiraProjectKey: "ACME", projectId: "private-project" }] },
			jenkins: { jobs: [{ id: "job", hostId: "jenkins", jobPath: "team/service", projectId: "private-project" }] },
		},
		rules: [{ id: "rule", kind: "sender", value: "bob@example.com", note: null, createdAt: 1 }],
		templates: [{ id: "review", name: "Review", projectId: "private-project", promptTemplate: "Review {title}." }],
	},
};

describe("Work profile template import", () => {
	it("imports useful settings without credentials, identities, routes, or automatic runs", async () => {
		const result = await readWorkProfileTemplate(new File([JSON.stringify(fixture)], "work-template.json"));
		expect(result.settings.paused).toBe(true);
		expect(result.settings.ai.applyTriageAutomatically).toBe(false);
		expect(Object.values(result.settings.ai.features).every(({ mode }) => mode === "off")).toBe(true);
		expect(result.settings.ai.features.meeting_prep.mode).toBe("off");
		expect(result.settings.watch.jenkins.jobs[0]).toMatchObject({ projectId: null, jobPath: "team/service" });
		expect(result.settings.rules).toEqual([]);
		expect(result.settings.watch.jira.routes).toEqual([]);
		expect(result.settings.watch.pullRequests.repositories[0]).toMatchObject({ projectId: null, repo: "demo" });
		expect(result.settings.watch.pullRequests.reviewPolicies?.[0]).toMatchObject({
			deploymentAuthors: [],
			codeOwnersBot: "",
		});
		expect(result.settings.templates[0]).toMatchObject({ projectId: null, promptTemplate: "Review {title}." });
		expect(result.settings.connections.slack).toMatchObject({ userId: "", userGroupIds: [] });
		expect(result.settings.connections.jenkins[0]?.commitAuthors).toEqual([]);
		expect(result.settings.connections.outlook).toEqual({
			tenantId: "example.com",
			clientId: "acme-outlook",
			account: "",
		});
		expect(JSON.stringify(result)).not.toMatch(/private-project|local-secret|alice|example-graph-user-id/);
	});

	it("rejects files that are not Work templates", async () => {
		await expect(readWorkProfileTemplate(new File(["{}"], "other.json"))).rejects.toThrow();
	});
});
