import { describe, expect, it } from "vitest";
import {
	createWorkReviewPolicy,
	workProfileSettingsSchema,
	workReviewPolicySchema,
} from "../../../../src/core/api/work.js";
import { exportWorkProfile, normalizeWorkProfile } from "../../../../src/work/work-profiles.js";

function configured() {
	const policy = createWorkReviewPolicy("new-host");
	policy.codeOwnersRepositories = ["TEAM/services"];
	policy.codeOwnersBot = "review-reporter";
	policy.trustCodeOwnersFallback = true;
	policy.deploymentAuthors = ["mallory"];
	policy.deploymentRepositories = [{ repository: "TEAM/deploy", paths: ["app/service/", "infra/file.yaml"] }];
	return workProfileSettingsSchema.parse({
		id: "profile",
		name: "Code reviews",
		createdAt: 1,
		updatedAt: 1,
		connections: {
			gitHosts: [
				{ id: policy.hostId, provider: "bitbucket_server", baseUrl: "https://git.example.org", username: "alex" },
			],
		},
		watch: {
			pullRequests: {
				reviewPolicies: [policy],
				repositories: [{ hostId: policy.hostId, namespace: "TEAM", repo: "services" }],
			},
		},
	});
}

describe("Bitbucket review policy profiles", () => {
	it("rekeys policies with new host IDs and removes identities, not restrictions, on template export", () => {
		const profile = normalizeWorkProfile(configured());
		const id = profile.connections.gitHosts[0]?.id;
		expect(id).not.toBe("new-host");
		expect(profile.watch.pullRequests.repositories[0]?.hostId).toBe(id);
		expect(profile.watch.pullRequests.reviewPolicies?.[0]?.hostId).toBe(id);
		const template = exportWorkProfile(profile);
		expect(JSON.stringify(template)).not.toMatch(/mallory|review-reporter|alex/);
		expect(template.settings.watch.pullRequests.reviewPolicies?.[0]).toMatchObject({
			deploymentAuthors: [],
			deploymentRepositories: [{ repository: "TEAM/deploy" }],
			codeOwnersBot: "",
			codeOwnersRepositories: ["TEAM/services"],
		});
		expect(template.settings.watch.pullRequests.reviewPolicies?.[0]?.trustCodeOwnersFallback).toBeUndefined();
		expect(normalizeWorkProfile(profile, profile)).toEqual(profile);
		const other = structuredClone(profile);
		for (const host of other.connections.gitHosts) host.username = "another";
		expect(
			normalizeWorkProfile(other, profile).watch.pullRequests.reviewPolicies?.[0]?.trustCodeOwnersFallback,
		).toBeUndefined();
		expect(profile.watch.pullRequests.reviewPolicies?.[0]?.deploymentAuthors).toEqual(["mallory"]);
	});

	it("rejects duplicated, detached or GitHub policies", () => {
		const profile = configured();
		for (const policies of [
			[createWorkReviewPolicy("missing")],
			[createWorkReviewPolicy("new-host"), createWorkReviewPolicy("new-host")],
		]) {
			profile.watch.pullRequests.reviewPolicies = policies;
			expect(() => normalizeWorkProfile(profile)).toThrow(/Bitbucket/);
		}
		profile.watch.pullRequests.reviewPolicies = [createWorkReviewPolicy("new-host")];
		for (const host of profile.connections.gitHosts) host.provider = "github";
		expect(() => normalizeWorkProfile(profile)).toThrow(/Bitbucket/);
	});

	it("rejects invalid ownership selectors and ambiguous case variants", () => {
		const policy = createWorkReviewPolicy("host");
		for (const path of [
			"",
			"/",
			"*",
			"./",
			"../other",
			"dir//name",
			"dir/..",
			"dir/*",
			"dir/[ab]",
			"dir\\file",
			"/root",
			"C:/dir",
		]) {
			policy.deploymentRepositories = [{ repository: "TEAM/deploy", paths: [path] }];
			expect(workReviewPolicySchema.safeParse(policy).success, path).toBe(false);
		}
		policy.deploymentRepositories = [
			{ repository: "TEAM/deploy", paths: [] },
			{ repository: "team/DEPLOY", paths: ["service"] },
		];
		expect(workReviewPolicySchema.safeParse(policy).success).toBe(false);
	});
});
