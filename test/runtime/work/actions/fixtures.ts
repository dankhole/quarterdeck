import { vi } from "vitest";
import {
	type WorkAction,
	type WorkActionPayload,
	type WorkProfileSettings,
	workItemSchema,
	workProfileSettingsSchema,
} from "../../../../src/core/api/work.js";
import { createWorkActionExecutors } from "../../../../src/work/actions/index.js";
import { hashWorkActionPayload } from "../../../../src/work/actions/payload-hash.js";
import type {
	WorkActionContext,
	WorkCredentialAccess,
	WorkCredentialReadResult,
	WorkHttpClient,
	WorkHttpRequest,
	WorkHttpResult,
} from "../../../../src/work/types.js";

export const head = "a".repeat(40);
export const oldHead = "b".repeat(40);
export const secret = "synthetic-token";
export const pr = { hostId: "git", namespace: "ACME", repo: "sample", number: 42 };
export const jiraKey = "ACME-17";
export const channelId = "C01234";
export const workspace = "https://slack.example.com";
export const threadTs = "1234567890.098765";

const executors = createWorkActionExecutors();
export function executorFor(payload: WorkActionPayload) {
	const matches = executors.filter((entry) => entry.kinds.includes(payload.kind));
	const [executor] = matches;
	if (matches.length !== 1 || !executor) throw new Error(`Expected exactly one executor for ${payload.kind}`);
	return executor;
}

export function ok(body: unknown, status = 200): WorkHttpResult {
	return { kind: "ok", status, headers: {}, body };
}

export function httpError(status: number): WorkHttpResult {
	return { kind: "http_error", status, headers: {}, body: { secret } };
}

type TestOptions = {
	provider?: "github" | "bitbucket_server";
	gitBase?: string;
	jiraAuth?: "cloud_basic" | "bearer";
	jiraUsername?: string;
	practice?: boolean;
	credential?: WorkCredentialReadResult;
	identity?: WorkHttpResult;
};

export function setup(payload: WorkActionPayload, responses: WorkHttpResult[], options: TestOptions = {}) {
	const profile: WorkProfileSettings = workProfileSettingsSchema.parse({
		id: "profile",
		name: "Example",
		createdAt: 1,
		updatedAt: 1,
		practiceMode: options.practice,
		connections: {
			gitHosts: [
				{
					id: "git",
					provider: options.provider ?? "github",
					baseUrl: options.gitBase ?? "https://code.example.com/context",
					username: "alice",
				},
			],
			jira: {
				baseUrl: "https://jira.example.com/context",
				authKind: options.jiraAuth ?? "cloud_basic",
				email: "alice@example.com",
				username: options.jiraUsername,
			},
			slack: { workspaceUrl: workspace, userId: "U01234" },
		},
	});
	const item = workItemSchema.parse({
		id: "item",
		profileId: profile.id,
		source: "manual",
		sourceKey: "fixture",
		kind: "manual",
		title: "Item",
		reason: "Test",
		url: null,
		state: "needs_you",
		stateSource: "rule",
		snoozedUntil: null,
		hiddenByRuleId: null,
		groupKeys: [],
		parentItemId: null,
		sourceVersion: "test",
		sourceUpdatedAt: 1,
		firstSeenAt: 1,
		updatedAt: 1,
		changeNote: null,
		sourceClosed: false,
		messages: [],
		body: null,
		facet: { source: "manual" },
		taskLinks: [],
		unread: true,
	});
	const executor = executorFor(payload);
	const controller = new AbortController();
	const request = vi.fn<WorkHttpClient["request"]>(async (_request: WorkHttpRequest) => {
		const response = responses.shift();
		if (!response) throw new Error("Unexpected HTTP request");
		return response;
	});
	const read = vi.fn<WorkCredentialAccess["read"]>(async () => options.credential ?? { status: "found", secret });
	const credentials: WorkCredentialAccess = { read };
	const identityRequest = vi.fn<WorkHttpClient["request"]>(async ({ url }) => {
		if (options.identity) return options.identity;
		if (url.endsWith("/auth.test")) return ok({ ok: true, user_id: "U01234", url: `${workspace}/` });
		if (url.endsWith("/user")) return ok({ login: "alice" });
		return { kind: "ok", status: 200, body: { values: [], isLastPage: true }, headers: { "X-AUSERNAME": "alice" } };
	});
	const http: WorkHttpClient = {
		request: (input) =>
			/\/(?:auth\.test|user|projects\?limit=1)$/.test(input.url) ? identityRequest(input) : request(input),
	};
	const context: WorkActionContext = { profile, item, credentials, http, signal: controller.signal };
	const action: WorkAction = {
		id: "action",
		profileId: profile.id,
		itemId: item.id,
		payload,
		payloadHash: hashWorkActionPayload(payload),
		status: "executing",
		origin: "user",
		suggestionId: null,
		basedOnVersion: item.sourceVersion,
		preview: executor.describe(payload, profile),
		practice: profile.practiceMode,
		createdAt: 1,
		approvedAt: 2,
		completedAt: null,
		resultUrl: null,
		message: null,
	};
	return {
		action,
		context,
		controller,
		request,
		identityRequest,
		read,
		executor,
		execute: () => executor.execute(action, context),
	};
}
