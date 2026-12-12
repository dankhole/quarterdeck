import {
	type WorkGitHostProvider,
	type WorkProfileSettings,
	workItemSchema,
	workProfileSettingsSchema,
} from "../../../../src/core/api/work.js";
import type { WorkSuggestionRunRequest } from "../../../../src/work/types.js";

export const HEAD = "a".repeat(40);
export const PATCH =
	"diff --git a/src/sample.ts b/src/sample.ts\n--- a/src/sample.ts\n+++ b/src/sample.ts\n@@ -1 +1 @@\n-old\n+new\n";

export function createProfile(
	provider: WorkGitHostProvider = "github",
	baseUrl = "https://example.com/code",
): WorkProfileSettings {
	return workProfileSettingsSchema.parse({
		id: "profile-1",
		name: "ACME",
		createdAt: 1,
		updatedAt: 1,
		connections: { gitHosts: [{ id: "host-1", provider, baseUrl, username: "alice" }] },
		watch: {
			pullRequests: {
				repositories: [{ hostId: "host-1", namespace: "ACME", repo: "widgets", projectId: "project-1" }],
			},
		},
	});
}

export function createItem(provider: WorkGitHostProvider = "github", head = HEAD, itemId = "item-1", number = 7) {
	return workItemSchema.parse({
		id: itemId,
		profileId: "profile-1",
		source: "pull_request",
		sourceKey: "pr:host-1:ACME/widgets#7",
		kind: "pr_review_requested",
		title: "Refresh widgets",
		reason: "Requested review",
		url: "https://example.com/code/ACME/widgets/pull/7",
		state: "for_review",
		stateSource: "rule",
		snoozedUntil: null,
		hiddenByRuleId: null,
		groupKeys: [],
		parentItemId: null,
		sourceVersion: head,
		sourceUpdatedAt: 1,
		firstSeenAt: 1,
		updatedAt: 1,
		changeNote: null,
		sourceClosed: false,
		messages: [],
		body: "Test PR",
		taskLinks: [],
		unread: true,
		facet: {
			source: "pull_request",
			provider,
			hostId: "host-1",
			namespace: "ACME",
			repo: "widgets",
			number,
			author: "alice",
			authorDisplayName: "Alice",
			sourceBranch: "topic",
			targetBranch: "main",
			headCommit: head,
			draft: false,
			state: "open",
			queues: ["needs_my_review"],
			reviewers: [],
			blockers: [],
			changedLines: 2,
			threadsAwaitingYou: 0,
			threadsAwaitingOthers: 0,
			verificationNote: null,
		},
	});
}

export function createRequest(overrides: Partial<WorkSuggestionRunRequest> = {}): WorkSuggestionRunRequest {
	return {
		feature: "summary",
		profile: createProfile(),
		item: createItem(),
		agent: { agentId: "claude", claudeOptions: { model: "sonnet", effort: "low" } },
		promptNotes: null,
		question: null,
		context: { diff: null, reviewWorktreePath: null, previousNotes: [], digest: null },
		signal: new AbortController().signal,
		timeoutMs: 5000,
		...overrides,
	};
}
