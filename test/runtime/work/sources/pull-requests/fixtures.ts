import { expect } from "vitest";
import {
	type WorkGitHostProvider,
	workProfileSettingsSchema,
	workPullRequestFacetSchema,
} from "../../../../../src/core/api/work.js";
import { createPullRequestSourceConnector } from "../../../../../src/work/sources/pull-requests/index.js";
import type {
	WorkHttpRequest,
	WorkHttpResult,
	WorkSourceContext,
	WorkSourceObservation,
} from "../../../../../src/work/types.js";

export const iso = "2026-02-02T12:00:00Z";
export const now = Date.parse(iso);
export const head = "1234567890abcdef1234567890abcdef12345678";
export const oldHead = "abcdef1234567890abcdef1234567890abcdef12";
export const alice = { name: "alice", displayName: "Alice" };
export const bob = { name: "bob", displayName: "Bob" };
export const bbPullPath = "/scm/rest/api/1.0/projects/ACME/repos/widgets/pull-requests";
export const ghRepoPath = "/api/v3/repos/ACME/widgets";
export const ghPullPath = `${ghRepoPath}/pulls`;

export function bbPull(number: number, replacements: Record<string, unknown> = {}) {
	return {
		id: number,
		state: "OPEN",
		title: "ACME-42 Add widgets",
		description: "A synthetic change",
		draft: false,
		updatedDate: now,
		fromRef: { id: "refs/heads/topic/ACME-43", displayId: "topic/ACME-43", latestCommit: head },
		toRef: { id: "refs/heads/main", displayId: "main" },
		author: { user: bob },
		reviewers: [{ user: alice, role: "REVIEWER", approved: false, status: "UNAPPROVED" }],
		...replacements,
	};
}

export function ghPull(number: number, replacements: Record<string, unknown> = {}) {
	return {
		number,
		state: "open",
		title: "ACME-42 Add widgets",
		body: "A synthetic change",
		draft: false,
		updated_at: iso,
		head: { ref: "topic/ACME-43", sha: head },
		base: { ref: "main" },
		user: { login: "bob", type: "User" },
		requested_reviewers: [{ login: "alice", type: "User" }],
		requested_teams: [],
		...replacements,
	};
}

export const ok = (body: unknown, headers: Record<string, string> = {}): WorkHttpResult => ({
	kind: "ok",
	status: 200,
	body,
	headers,
});
export const httpError = (status: number, headers: Record<string, string> = {}): WorkHttpResult => ({
	kind: "http_error",
	status,
	body: { message: "Provider content must not leak to health" },
	headers,
});
export const page = (values: unknown[], start = 0) => ok({ values, start, isLastPage: true });
export const metadata = (
	decision: string | null = null,
	roots: [string, boolean][] = [],
	pageInfo = { hasNextPage: false, endCursor: null } as { hasNextPage: boolean; endCursor: string | null },
) =>
	ok({
		data: {
			repository: {
				pullRequest: {
					headRefOid: head,
					reviewDecision: decision,
					reviewThreads: {
						pageInfo,
						nodes: roots.map(([id, isResolved]) => ({ isResolved, comments: { nodes: [{ id }] } })),
					},
				},
			},
		},
	});

export function bbComment(id: number, author = bob, text = "Could you take another look?", comments: unknown[] = []) {
	return { id, author, text, comments, version: 0, state: "OPEN", createdDate: now + id * 1000 };
}

export function activity(id: number, comment: unknown, extra: Record<string, unknown> = {}) {
	return { id, action: "COMMENTED", commentAction: "ADDED", createdDate: now + id * 1000, comment, ...extra };
}

export function ghComment(id: number, login: string, parent?: number, body = "Can you take a look?") {
	return {
		id,
		node_id: `PRRC_${id}`,
		user: { login, type: "User" },
		body,
		created_at: iso,
		updated_at: iso,
		in_reply_to_id: parent,
	};
}

export type Route = (url: URL, request: WorkHttpRequest) => WorkHttpResult;

export function bbFallback(url: URL): WorkHttpResult {
	if (url.pathname.endsWith("/merge")) return ok({ canMerge: true, conflicted: false, vetoes: [] });
	if (/\/(?:activities|blocker-comments|builds)$/.test(url.pathname))
		return page([], Number(url.searchParams.get("start")));
	throw new Error(`Unexpected request: ${url.pathname}${url.search}`);
}

export function ghFallback(url: URL): WorkHttpResult {
	if (url.pathname === "/api/graphql") return metadata();
	if (/\/(?:reviews|comments|statuses)$/.test(url.pathname)) return ok([]);
	if (url.pathname.endsWith("/check-runs")) return ok({ total_count: 0, check_runs: [] });
	throw new Error(`Unexpected request: ${url.pathname}${url.search}`);
}

export function scenario(
	provider: WorkGitHostProvider,
	route: Route,
	options: {
		includeDrafts?: boolean;
		repositories?: string[];
		openSourceKeys?: string[];
		baseUrl?: string;
		missingCredential?: boolean;
	} = {},
) {
	const source = createPullRequestSourceConnector();
	const requests: WorkHttpRequest[] = [];
	const slots: string[] = [];
	const signal = new AbortController().signal;
	const context: WorkSourceContext = {
		profile: workProfileSettingsSchema.parse({
			id: "test",
			name: "Test",
			createdAt: now,
			updatedAt: now,
			connections: {
				gitHosts: [
					{
						id: "host",
						provider,
						baseUrl:
							options.baseUrl ??
							(provider === "github" ? "https://github.example.com" : "https://bitbucket.example.com/scm"),
						username: "alice",
					},
				],
			},
			watch: {
				pullRequests: {
					repositories: (options.repositories ?? ["widgets"]).map((repo) => ({
						hostId: "host",
						namespace: "ACME",
						repo,
					})),
					includeDrafts: options.includeDrafts ?? false,
				},
			},
		}),
		credentials: {
			async read(slot) {
				slots.push(slot);
				return options.missingCredential ? { status: "missing" } : { status: "found", secret: "synthetic-token" };
			},
		},
		http: {
			async request(request) {
				requests.push(request);
				expect(request.headers?.Authorization).toBe("Bearer synthetic-token");
				expect(request.signal).toBe(signal);
				const url = new URL(request.url);
				expect(url.hostname.endsWith(".example.com")).toBe(true);
				if (request.method !== "GET") {
					expect(request.method).toBe("POST");
					expect(url.pathname).toBe("/api/graphql");
					expect(request.body).toMatchObject({ query: expect.stringMatching(/^query /) });
				}
				return route(url, request);
			},
		},
		cursor: null,
		lookbackSince: now - 60_000,
		now: () => now,
		openSourceKeys: options.openSourceKeys ?? [],
		signal,
	};
	return { source, context, requests, slots };
}

export function facet(observation: WorkSourceObservation | undefined) {
	return workPullRequestFacetSchema.parse(observation?.facet);
}
