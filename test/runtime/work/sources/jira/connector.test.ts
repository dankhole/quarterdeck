import { describe, expect, it, vi } from "vitest";
import { workProfileSettingsSchema } from "../../../../../src/core/api/work.js";
import { createJiraSourceConnector } from "../../../../../src/work/sources/jira/index.js";
import type {
	WorkCredentialReadResult,
	WorkHttpRequest,
	WorkHttpResult,
	WorkSourceContext,
} from "../../../../../src/work/types.js";

const connector = createJiraSourceConnector();
const UPDATED = "2026-07-06T14:00:00.000+0000";
const NOW = Date.parse(UPDATED) + 3000;
const CLOUD_ME = { accountId: "id-alice", displayName: "Alice" };
const SERVER_ME = { key: "user-alice", name: "alice", displayName: "Alice" };
const board = { id: "acme-board", name: "Team board", kind: "board", boardId: 7 };
const filter = { id: "acme-filter", name: "Team filter", kind: "filter", jql: "project = ACME ORDER BY updated DESC" };

function issue(key: string, fields: Record<string, unknown> = {}) {
	return {
		key,
		fields: {
			summary: `Investigate ${key}`,
			project: { key: "ACME" },
			updated: UPDATED,
			issuetype: { name: "Story" },
			status: { id: "100", name: "Open", statusCategory: { key: "new" } },
			...fields,
		},
	};
}

function done(key: string, fields: Record<string, unknown> = {}) {
	return issue(key, { status: { id: "300", name: "Resolved", statusCategory: { key: "done" } }, ...fields });
}

function body(data: unknown): WorkHttpResult {
	return { kind: "ok", status: 200, body: data, headers: {} };
}

function httpError(status: number, headers: Record<string, string> = {}): WorkHttpResult {
	return { kind: "http_error", status, headers, body: { errorMessages: ["Do not expose server error bodies"] } };
}

function setup(
	flavor: "cloud_basic" | "bearer",
	boards: unknown[],
	handle: (url: URL, request: WorkHttpRequest) => WorkHttpResult,
	options: { openSourceKeys?: string[]; cursor?: unknown; lookbackSince?: number; baseUrl?: string } = {},
) {
	const baseUrl = options.baseUrl ?? "https://jira.example.com/context/";
	const profile = workProfileSettingsSchema.parse({
		id: "profile",
		name: "Work profile",
		createdAt: 0,
		updatedAt: 0,
		connections: { jira: { baseUrl, authKind: flavor, email: flavor === "cloud_basic" ? "alice@example.com" : "" } },
		watch: { jira: { boards } },
	});
	const signal = new AbortController().signal;
	const request = vi.fn(async (request: WorkHttpRequest) => {
		expect(request.method).toBe("GET");
		expect(request.signal).toBe(signal);
		const url = new URL(request.url);
		expect(url.origin).toBe("https://jira.example.com");
		expect(url.pathname.startsWith("/context/")).toBe(true);
		expect(request.headers?.Authorization).toBe(
			flavor === "cloud_basic"
				? `Basic ${Buffer.from("alice@example.com:example-token").toString("base64")}`
				: "Bearer example-token",
		);
		return handle(url, request);
	});
	const read = vi.fn(async (): Promise<WorkCredentialReadResult> => ({ status: "found", secret: "example-token" }));
	const context: WorkSourceContext = {
		profile,
		credentials: { read },
		http: { request },
		signal,
		now: () => NOW,
		cursor: options.cursor ?? null,
		lookbackSince: options.lookbackSince ?? 0,
		openSourceKeys: options.openSourceKeys ?? [],
	};
	return { context, request, read };
}

async function sync(context: WorkSourceContext) {
	const result = await connector.sync(context);
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.failure.message);
	return result.result;
}

function unexpected(url: URL): never {
	throw new Error(`Unexpected Jira fixture request: ${url.pathname}${url.search}`);
}

describe("Work Jira Cloud source", () => {
	it("joins Agile and JQL pages, maps columns and assignees, and renders ADF as safe text", async () => {
		const aliceIssue = issue("ACME-1", {
			assignee: CLOUD_ME,
			priority: { name: "High" },
			labels: ["example-label"],
			parent: { key: "ACME-50", fields: { issuetype: { name: "Feature", hierarchyLevel: 1 } } },
			description: {
				type: "doc",
				version: 1,
				content: [
					{ type: "heading", content: [{ type: "text", text: "Summary" }] },
					{
						type: "paragraph",
						content: [
							{ type: "text", text: "Read the " },
							{ type: "text", text: "guide", marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] },
							{ type: "hardBreak" },
							{ type: "inlineCard", attrs: { url: "https://example.com/guide" } },
							{ type: "inlineCard", attrs: { url: "javascript:alert(2)" } },
						],
					},
					{ type: "media", attrs: { url: "https://example.com/hidden" } },
					{
						type: "bulletList",
						content: [
							{
								type: "listItem",
								content: [{ type: "paragraph", content: [{ type: "text", text: "Check the result" }] }],
							},
						],
					},
				],
			},
		});
		const bobIssue = issue("ACME-2", {
			assignee: { accountId: "id-bob", displayName: "Alice" },
			status: { id: "200", name: "Coding", statusCategory: { key: "indeterminate" } },
			epic: { key: "ACME-90" },
		});
		const { context, read } = setup("cloud_basic", [board, filter], (url) => {
			switch (url.pathname) {
				case "/context/rest/api/3/myself":
					return body(CLOUD_ME);
				case "/context/rest/agile/1.0/board/7/configuration":
					return body({
						columnConfig: {
							columns: [
								{ name: "Queued", statuses: [{ id: "100" }] },
								{ name: "Working", statuses: [{ id: 200 }, { id: "201" }] },
							],
						},
					});
				case "/context/rest/agile/1.0/board/7/issue":
					expect(url.searchParams.get("fields")).toContain("epic");
					return url.searchParams.get("startAt") === "0"
						? body({ issues: [aliceIssue], startAt: 0, maxResults: 1, total: 2 })
						: body({ issues: [bobIssue], startAt: 1, maxResults: 1, total: 2 });
				case "/context/rest/api/3/search/jql":
					expect(url.searchParams.get("jql")).toBe(filter.jql);
					if (!url.searchParams.has("nextPageToken")) {
						return body({ issues: [aliceIssue], isLast: false, nextPageToken: "cursor+/=" });
					}
					expect(url.searchParams.get("nextPageToken")).toBe("cursor+/=");
					return body({
						issues: [issue("ACME-3", { assignee: CLOUD_ME, status: { name: "Other" } })],
						isLast: true,
					});
				default:
					return unexpected(url);
			}
		});

		expect(connector.isConfigured(context.profile)).toBe(true);
		const result = await sync(context);
		expect(read).toHaveBeenCalledWith("jira", { signal: context.signal });
		expect(result).toMatchObject({ complete: true, warning: null, closedKeys: [], cursor: NOW });
		expect(result.observations).toMatchObject([
			{
				kind: "jira_assigned",
				suggestedState: "needs_you",
				sourceKey: "jira:ACME-1",
				ownGroupKey: "jira:ACME-1",
				groupKeys: ["jira:ACME-1"],
				sourceVersion: UPDATED,
				sourceUpdatedAt: Date.parse(UPDATED),
				url: "https://jira.example.com/context/browse/ACME-1",
				body: "Summary\n\nRead the guide\nhttps://example.com/guide\n\n- Check the result",
				facet: {
					boardIds: [board.id, filter.id],
					column: "Queued",
					labels: ["example-label"],
					epicKey: "ACME-50",
					priority: "High",
					assignedToMe: true,
					statusCategory: "todo",
				},
			},
			{
				kind: "jira_board",
				suggestedState: "watching",
				facet: {
					boardIds: [board.id],
					column: "Working",
					epicKey: "ACME-90",
					assignedToMe: false,
					statusCategory: "in_progress",
				},
			},
			{
				kind: "jira_assigned",
				suggestedState: "watching",
				facet: { boardIds: [filter.id], column: null, statusCategory: "unknown" },
			},
		]);
	});

	it("only closes previously open issues actually reported done, even when a filter excludes them", async () => {
		const { context } = setup(
			"cloud_basic",
			[filter],
			(url) => {
				if (url.pathname.endsWith("/myself")) return body(CLOUD_ME);
				const jql = url.searchParams.get("jql");
				if (jql === filter.jql) {
					return body({
						issues: [
							done("ACME-1"),
							done("ACME-2"),
							issue("ACME-6", { updated: "2025-01-01" }),
							issue("ACME-7", { updated: "2025-01-01" }),
						],
						isLast: true,
					});
				}
				expect(jql).toBe('key in ("ACME-3","ACME-4","ACME-5") AND statusCategory = Done');
				expect(url.searchParams.get("fields")).toBe("status");
				return body({ issues: [done("ACME-3"), issue("ACME-4"), done("ACME-99")], isLast: true });
			},
			{
				openSourceKeys: [
					"jira:ACME-1",
					"jira:ACME-3",
					"jira:ACME-4",
					"jira:ACME-5",
					"jira:ACME-6",
					"jira:",
					"slack:ACME-1",
				],
				lookbackSince: Date.parse("2026-07-05"),
			},
		);
		const result = await sync(context);
		expect(result.complete).toBe(true);
		expect(result.closedKeys).toEqual(["jira:ACME-1", "jira:ACME-3"]);
		expect(result.outOfScopeKeys).toEqual(["jira:ACME-4", "jira:ACME-5"]);
		expect(result.observations.map(({ sourceKey }) => sourceKey)).toEqual(["jira:ACME-2", "jira:ACME-6"]);
		expect(result.observations[0]).toMatchObject({ sourceClosed: true, suggestedState: "watching" });
	});

	it.each(["complete", "incomplete watch", "incomplete closure check"])(
		"only marks absent keys out of scope after a complete scan (%s)",
		async (scan) => {
			const { context } = setup(
				"cloud_basic",
				[board, filter],
				(url) => {
					if (url.pathname.endsWith("/myself")) return body(CLOUD_ME);
					if (url.pathname.endsWith("/configuration")) return body({ columnConfig: { columns: [] } });
					if (url.pathname.endsWith("/issue")) return body({ issues: [issue("ACME-1")], total: 1 });
					if (url.searchParams.get("jql") === filter.jql) {
						if (!url.searchParams.has("nextPageToken")) return body({ issues: [], nextPageToken: "two" });
						return body({ issues: [issue("ACME-2")], isLast: scan !== "incomplete watch" });
					}
					expect(url.searchParams.get("jql")).toBe('key in ("ACME-3") AND statusCategory = Done');
					return scan === "incomplete closure check" ? httpError(503) : body({ issues: [], isLast: true });
				},
				{ openSourceKeys: ["jira:ACME-1", "jira:ACME-2", "jira:ACME-3"] },
			);
			const result = await sync(context);
			expect(result).toMatchObject({
				complete: scan === "complete",
				closedKeys: [],
				outOfScopeKeys: scan === "complete" ? ["jira:ACME-3"] : [],
			});
			expect(result.observations.map(({ sourceKey }) => sourceKey)).toEqual(["jira:ACME-1", "jira:ACME-2"]);
		},
	);

	it("versions snapshots by updated time but changes attention only for my assignment or the status category", async () => {
		const bob = { accountId: "id-bob", displayName: "Bob" };
		const open = { name: "Open", statusCategory: { key: "new" } };
		const inProgress = { name: "Working", statusCategory: { key: "indeterminate" } };
		const revisions = [
			{ assignee: CLOUD_ME, status: open },
			{ assignee: CLOUD_ME, status: { ...open, name: "Ready" }, description: "Updated details" },
			{ assignee: bob, status: open },
			{ assignee: bob, status: inProgress },
			{ assignee: CLOUD_ME, status: inProgress },
		].map((fields, index) =>
			issue("ACME-1", { ...fields, updated: new Date(Date.parse(UPDATED) + index).toISOString() }),
		);
		const observations = [];
		for (const revision of revisions) {
			const { context } = setup("cloud_basic", [filter], (url) =>
				url.pathname.endsWith("/myself") ? body(CLOUD_ME) : body({ issues: [revision], isLast: true }),
			);
			const result = await sync(context);
			observations.push(result.observations[0]);
		}
		expect(observations.map(({ sourceVersion }) => sourceVersion)).toEqual(
			revisions.map(({ fields }) => fields.updated),
		);
		expect(observations.map(({ sourceUpdatedAt }) => sourceUpdatedAt)).toEqual(
			revisions.map(({ fields }) => Date.parse(fields.updated)),
		);
		const [initial, edited, reassigned, moved, assignedBack] = observations.map(
			({ attentionVersion }) => attentionVersion,
		);
		expect(initial).toBeDefined();
		expect(edited).toBe(initial);
		expect(reassigned).not.toBe(edited);
		expect(moved).not.toBe(reassigned);
		expect(assignedBack).not.toBe(moved);
	});

	it.each(["repeat", "missing", "conflicting", "limit"])(
		"marks %s cursor pagination incomplete and keeps good rows",
		async (kind) => {
			let page = 0;
			const { context, request } = setup(
				"cloud_basic",
				[filter],
				(url) => {
					if (url.pathname.endsWith("/myself")) return body(CLOUD_ME);
					page++;
					return body({
						issues: [issue(`ACME-${page}`)],
						isLast: kind === "conflicting",
						...(kind === "missing" ? {} : { nextPageToken: kind === "repeat" ? "same" : `page-${page}` }),
					});
				},
				{ cursor: { previous: true } },
			);
			const result = await sync(context);
			expect(result).toMatchObject({ complete: false, closedKeys: [], cursor: { previous: true } });
			expect(result.warning).toContain(
				kind === "limit" ? "safety limit" : kind === "conflicting" ? "conflicting" : "did not advance",
			);
			expect(result.observations.length).toBe(kind === "repeat" ? 2 : kind === "limit" ? 50 : 1);
			expect(request).toHaveBeenCalledTimes(result.observations.length + 1);
		},
	);

	it("does not accept a display name alone as a Cloud identity", async () => {
		const { context } = setup("cloud_basic", [filter], () => body({ displayName: "Alice" }));
		expect(await connector.testConnection(context, "jira")).toMatchObject({ ok: false, identity: null });
	});
});

describe("Work Jira Server/Data Center source", () => {
	it("uses bearer auth and REST v2, reads JQL startAt/total and finds instance-specific epic links", async () => {
		const { context } = setup("bearer", [filter], (url) => {
			switch (url.pathname) {
				case "/context/rest/api/2/myself":
					return body(SERVER_ME);
				case "/context/rest/api/2/field":
					return body([
						{ id: "summary", schema: { type: "string" } },
						{ id: "customfield_16002", schema: { custom: "com.pyxis.greenhopper.jira:gh-epic-link" } },
					]);
				case "/context/rest/api/2/search":
					expect(url.searchParams.get("fields")).toContain("customfield_16002");
					expect(url.searchParams.get("jql")).toBe(filter.jql);
					return url.searchParams.get("startAt") === "0"
						? body({
								issues: [
									issue("ACME-1", {
										assignee: { name: "ALICE" },
										description: "h1. Server text\n\n[Guide|https://example.com]",
										customfield_16002: "ACME-44",
									}),
								],
								startAt: 0,
								total: 2,
							})
						: body({
								issues: [issue("ACME-2", { assignee: { key: "user-bob", name: "alice" } })],
								startAt: 1,
								total: 2,
							});
				default:
					return unexpected(url);
			}
		});
		expect(await connector.testConnection(context, "jira")).toEqual({
			ok: true,
			identity: "Alice",
			message: "Connected to Jira.",
		});
		const result = await sync(context);
		expect(result.complete).toBe(true);
		expect(result.observations).toMatchObject([
			{
				kind: "jira_assigned",
				suggestedState: "needs_you",
				body: "h1. Server text\n\n[Guide|https://example.com]",
				facet: { epicKey: "ACME-44" },
			},
			{ kind: "jira_board", suggestedState: "watching" },
		]);
	});

	it("keeps board issues when column configuration fails and flags unexpected offset/malformed rows", async () => {
		const { context } = setup("bearer", [board], (url) => {
			if (url.pathname.endsWith("/myself")) return body(SERVER_ME);
			if (url.pathname.endsWith("/configuration")) return httpError(403);
			if (url.pathname.endsWith("/issue")) {
				return url.searchParams.get("startAt") === "0"
					? body({ issues: [issue("ACME-1"), { key: "ACME-2" }], total: 3, startAt: 0 })
					: body({ issues: [issue("ACME-3")], startAt: 0, total: 3 });
			}
			return unexpected(url);
		});
		const result = await sync(context);
		expect(result).toMatchObject({
			complete: false,
			warning: expect.stringContaining("unexpected issue page offset"),
			closedKeys: [],
		});
		expect(result.observations).toMatchObject([{ sourceKey: "jira:ACME-1", facet: { column: null } }]);
	});
});

describe("Work Jira source failures", () => {
	it("cannot send credentials to a non-local cleartext host or a URL with userinfo", async () => {
		for (const baseUrl of ["http://jira.example.com", "https://alice@jira.example.com"]) {
			const { context, request, read } = setup("bearer", [board], unexpected, { baseUrl });
			expect(connector.isConfigured(context.profile)).toBe(false);
			expect(await connector.testConnection(context, "jira")).toMatchObject({ ok: false, identity: null });
			expect(read).not.toHaveBeenCalled();
			expect(request).not.toHaveBeenCalled();
		}
	});

	it("classifies missing and rejected credentials without leaking API error bodies", async () => {
		const { context, read, request } = setup("cloud_basic", [board], () => httpError(401));
		read.mockResolvedValueOnce({ status: "missing" });
		expect(await connector.sync(context)).toMatchObject({ ok: false, failure: { kind: "auth_required" } });
		expect(request).not.toHaveBeenCalled();
		expect(await connector.sync(context)).toEqual({
			ok: false,
			failure: { kind: "auth_required", message: "Jira rejected the saved credentials or their permissions." },
		});
	});

	it("surfaces rate limiting during a paginated scan as a backoff signal", async () => {
		const { context, request } = setup("cloud_basic", [filter, board], (url) => {
			if (url.pathname.endsWith("/myself")) return body(CLOUD_ME);
			if (!url.searchParams.has("nextPageToken")) return body({ issues: [issue("ACME-1")], nextPageToken: "two" });
			return httpError(429, { "Retry-After": "8" });
		});
		expect(await connector.sync(context)).toMatchObject({
			ok: false,
			failure: { kind: "rate_limited", retryAfterMs: 8000 },
		});
		expect(request).toHaveBeenCalledTimes(3);
	});
});
