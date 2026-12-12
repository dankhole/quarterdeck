import { describe, expect, it, vi } from "vitest";
import {
	workItemFacetSchema,
	workItemMessageSchema,
	workProfileSettingsSchema,
} from "../../../../../src/core/api/work.js";
import {
	createPagerDutySourceConnector,
	preservePagerDutyNotes,
	shiftStatusAt,
} from "../../../../../src/work/sources/pagerduty/index.js";
import type { WorkHttpClient, WorkHttpResult, WorkSourceContext } from "../../../../../src/work/types.js";

const connector = createPagerDutySourceConnector();
const alice = { id: "alice", email: "Alice@example.com", summary: "Alice" };
const bob = { id: "bob", summary: "Bob" };
const start = "2026-07-06T12:00:00Z";
const NOW = Date.parse(start);
const end = "2026-07-06T16:00:00Z";
const key = (id: string) => `pagerduty:incident:${id}`;

function incident(id: string, fields: Record<string, unknown> = {}) {
	return {
		id,
		incident_number: 42,
		title: "Investigate elevated latency",
		description: "Short description",
		body: { details: "Synthetic diagnostic details" },
		status: "triggered",
		urgency: "high",
		created_at: "2026-04-06T12:00:00Z",
		service: { id: "api", summary: "ACME API" },
		teams: [{ id: "team", summary: "ACME team" }],
		assignments: [{ assignee: alice }],
		escalation_policy: { id: "ep", summary: "ACME rotation" },
		...fields,
	};
}

function ok(body: unknown): WorkHttpResult {
	return { kind: "ok", status: 200, body, headers: {} };
}

function httpError(status: number, headers: Record<string, string> = {}): WorkHttpResult {
	return { kind: "http_error", status, body: "untrusted response", headers };
}

function page(incidents: unknown[] = [], offset = 0, limit = 25, more = false) {
	return ok({ incidents, offset, limit, more });
}

function setup(
	handle: (url: URL) => WorkHttpResult,
	options: {
		watch?: Record<string, unknown>;
		email?: string;
		api?: string;
		now?: number;
		cursor?: unknown;
		keys?: string[];
		me?: unknown;
	} = {},
) {
	const profile = workProfileSettingsSchema.parse({
		id: "profile",
		name: "Work profile",
		createdAt: 0,
		updatedAt: 0,
		connections: {
			pagerduty: {
				apiBaseUrl: options.api ?? "https://api.example.com/",
				webUrl: "https://alerts.example.com",
				email: options.email ?? "alice@example.com",
			},
		},
		watch: { pagerduty: { onCallShifts: false, ...options.watch } },
	});
	const signal = new AbortController().signal;
	const read = vi.fn<WorkSourceContext["credentials"]["read"]>(async () => ({
		status: "found",
		secret: "synthetic-token",
	}));
	const request = vi.fn<WorkHttpClient["request"]>(async (input) => {
		expect(input).toMatchObject({
			method: "GET",
			signal,
			headers: { Authorization: "Token token=synthetic-token", Accept: "application/vnd.pagerduty+json;version=2" },
		});
		expect(input.body).toBeUndefined();
		const url = new URL(input.url);
		expect(url.origin).toBe("https://api.example.com");
		return url.pathname === "/users/me" ? ok({ user: options.me ?? alice }) : handle(url);
	});
	const context: WorkSourceContext = {
		profile,
		credentials: { read },
		http: { request },
		signal,
		now: () => options.now ?? NOW,
		lookbackSince: NOW - 2 * 86400_000,
		openSourceKeys: options.keys ?? [],
		cursor: options.cursor ?? null,
	};
	return { context, request, read };
}

async function sync(context: WorkSourceContext) {
	const reply = await connector.sync(context);
	if (!reply.ok) throw new Error(reply.failure.message);
	for (const observation of reply.result.observations) {
		workItemFacetSchema.parse(observation.facet);
		for (const message of observation.messages) workItemMessageSchema.parse(message);
	}
	return reply.result;
}

function unexpected(url: URL): never {
	throw new Error(`Unexpected PagerDuty fixture request: ${url.pathname}${url.search}`);
}

describe("PagerDuty source", () => {
	it("confirms the account before using a user token and rejects a mismatched or insecure setup", async () => {
		const { context, request, read } = setup(unexpected);
		await expect(connector.testConnection(context, "pagerduty")).resolves.toMatchObject({
			ok: true,
			identity: alice.email,
		});
		expect(read).toHaveBeenCalledWith("pagerduty", { signal: context.signal });
		expect(request).toHaveBeenCalledTimes(1);
		const mismatch = setup(unexpected, { email: "bob@example.com" });
		await expect(connector.sync(mismatch.context)).resolves.toMatchObject({
			ok: false,
			failure: { kind: "auth_required" },
		});
		expect(mismatch.request).toHaveBeenCalledTimes(1);
		const unsafe = setup(unexpected, { api: "http://api.example.com" });
		expect(connector.isConfigured(unsafe.context.profile)).toBe(false);
		await expect(connector.testConnection(unsafe.context, "pagerduty")).resolves.toMatchObject({
			ok: false,
			identity: null,
		});
		expect(unsafe.read).not.toHaveBeenCalled();
	});

	it("paginates assigned incidents and unions team/service watches at the selected urgency", async () => {
		const { context } = setup(
			(url) => {
				if (url.pathname.endsWith("/notes"))
					return ok({ notes: [{ id: "note-1", user: alice, created_at: start, content: "Example note" }] });
				if (url.pathname !== "/incidents") return unexpected(url);
				const params = url.searchParams;
				expect(params.getAll("statuses[]")).toEqual(["triggered", "acknowledged"]);
				expect(params.getAll("urgencies[]")).toEqual(["high"]);
				if (params.has("user_ids[]")) {
					expect(params.get("user_ids[]")).toBe("alice");
					return params.get("offset") === "0"
						? page([incident("mine")], 0, 1, true)
						: page([incident("acknowledged", { status: "acknowledged" })], 1, 1);
				}
				if (params.get("team_ids[]") === "team")
					return page([
						incident("mine"),
						incident("team-only", { assignments: [{ assignee: bob }], service: { id: "other" } }),
					]);
				if (params.get("service_ids[]") === "api")
					return page([
						incident("service-only", { assignments: [{ assignee: bob }], teams: [] }),
						incident("low", { urgency: "low" }),
					]);
				return unexpected(url);
			},
			{ watch: { teamIds: ["team"], serviceIds: ["api"], urgency: "high" } },
		);
		const result = await sync(context);
		expect(result.complete).toBe(true);
		expect(
			result.observations.map(({ sourceKey, kind, suggestedState }) => [sourceKey, kind, suggestedState]),
		).toEqual([
			[key("mine"), "incident_assigned", "needs_you"],
			[key("acknowledged"), "incident_assigned", "needs_you"],
			[key("team-only"), "incident_watching", "watching"],
			[key("service-only"), "incident_watching", "watching"],
		]);
		expect(result.observations[0]).toMatchObject({
			url: "https://alerts.example.com/incidents/mine",
			body: "Short description\n\nSynthetic diagnostic details",
			facet: {
				entity: "incident",
				incidentNumber: 42,
				serviceName: "ACME API",
				escalationPolicy: "ACME rotation",
				assignees: ["Alice"],
				assignedToMe: true,
			},
			messages: [{ id: "note-1", authorId: "alice", fromMe: true, at: NOW, text: "Example note" }],
		});
	});

	it("only closes positively resolved incidents and only moves verified reassignment out of scope on a complete read", async () => {
		const handle = (url: URL) => {
			switch (url.pathname) {
				case "/incidents":
					return page();
				case "/incidents/resolved":
					return ok({ incident: incident("resolved", { status: "resolved" }) });
				case "/incidents/resolved/notes":
					return ok({ notes: [] });
				case "/incidents/reassigned":
					return ok({ incident: incident("reassigned", { assignments: [{ assignee: bob }] }) });
				case "/incidents/missing":
					return httpError(404);
				default:
					return unexpected(url);
			}
		};
		const keys = [key("resolved"), key("reassigned")];
		const result = await sync(setup(handle, { keys }).context);
		expect(result).toMatchObject({
			complete: true,
			closedKeys: [key("resolved")],
			outOfScopeKeys: [key("reassigned")],
		});
		expect(result.observations[0]).toMatchObject({
			sourceClosed: true,
			suggestedState: "watching",
			facet: { status: "resolved" },
		});
		const partial = await sync(setup(handle, { keys: [...keys, key("missing")] }).context);
		expect(partial).toMatchObject({ complete: false, closedKeys: [key("resolved")], outOfScopeKeys: [] });
	});

	it.each([
		[429, "rate_limited"],
		[503, "unreachable"],
	] as const)("keeps base observations and previously read notes on a note HTTP %i", async (status, kind) => {
		let failure = false;
		const paths: string[] = [];
		const handle = (url: URL) => {
			paths.push(`${url.pathname}:${url.searchParams.get("offset") ?? ""}`);
			if (url.pathname === "/incidents")
				return url.searchParams.get("offset") === "0"
					? page([incident("first")], 0, 1, true)
					: page([incident("second")], 1, 1);
			if (failure && url.pathname === "/incidents/first/notes")
				return httpError(status, { "RateLimit-Reset": "12" });
			return ok({ notes: [{ id: "note-1", created_at: start, content: "Previously fetched note" }] });
		};
		const original = await sync(setup(handle).context);
		const [previous] = original.observations;
		failure = true;
		paths.length = 0;
		const reply = await connector.sync(
			setup(handle, { cursor: original.cursor, keys: [key("first"), key("second")] }).context,
		);
		expect(reply).toMatchObject({
			ok: false,
			failure: status === 429 ? { kind, retryAfterMs: 12000 } : { kind },
			partialResult: { complete: false, outOfScopeKeys: [] },
		});
		if (reply.ok || !reply.partialResult) throw new Error("Expected base incidents before enrichment failure");
		expect(paths).toEqual(["/incidents:0", "/incidents:1", "/incidents/first/notes:"]);
		expect(reply.partialResult.observations.map((row) => row.sourceKey)).toEqual([key("first"), key("second")]);
		const [pending] = reply.partialResult.observations;
		if (!pending || !previous) throw new Error("Missing previously observed incident");
		expect(preservePagerDutyNotes(pending, previous)).toMatchObject({
			messages: previous.messages,
			sourceVersion: previous.sourceVersion,
		});
		failure = false;
		const result = await sync(
			setup(handle, { cursor: reply.partialResult.cursor, keys: [key("first"), key("second")] }).context,
		);
		expect(result.complete).toBe(true);
		expect(result.observations.map((row) => row.messages[0]?.id)).toEqual(["note-1", "note-1"]);
	});

	it("a denied note does not stop base incident reads or enrichment of another incident", async () => {
		let denied = false;
		const handle = (url: URL) => {
			if (url.pathname === "/incidents")
				return page([incident("first", { status: denied ? "acknowledged" : "triggered" }), incident("second")]);
			if (denied && url.pathname === "/incidents/first/notes") return httpError(403);
			return ok({ notes: [{ id: "note-1", created_at: start, content: "Example note" }] });
		};
		const original = await sync(setup(handle).context);
		denied = true;
		const result = await sync(
			setup(handle, { cursor: original.cursor, keys: [key("first"), key("second")] }).context,
		);
		expect(result).toMatchObject({
			complete: false,
			warning: expect.stringContaining("cannot read some incident notes"),
			observations: [
				{ sourceKey: key("first"), facet: { status: "acknowledged" } },
				{ sourceKey: key("second"), messages: [{ id: "note-1" }] },
			],
		});
		const [pending] = result.observations;
		if (!pending) throw new Error("Missing base incident");
		const kept = preservePagerDutyNotes(pending, original.observations[0]);
		expect(kept.messages).toMatchObject([{ id: "note-1" }]);
		expect(kept.sourceVersion).not.toBe(original.observations[0]?.sourceVersion);
	});

	it("bounds detail checks and defers all out-of-scope decisions until the remaining details are checked", async () => {
		const keys = Array.from({ length: 25 }, (_, index) => key(`old-${index}`));
		const handle = (url: URL) => {
			if (url.pathname === "/incidents") return page();
			const id = url.pathname.split("/")[2];
			if (!id) return unexpected(url);
			return ok({ incident: incident(id, { assignments: [{ assignee: bob }] }) });
		};
		const first = setup(handle, { keys });
		const partial = await sync(first.context);
		expect(partial).toMatchObject({ complete: false, observations: [], closedKeys: [], outOfScopeKeys: [] });
		expect(first.request).toHaveBeenCalledTimes(26);
		const resumed = setup(handle, { keys, cursor: partial.cursor });
		expect(await sync(resumed.context)).toMatchObject({ complete: true, outOfScopeKeys: keys });
		expect(resumed.request).toHaveBeenCalledTimes(2);
	});

	it("discovers all current incidents before bounded note reads and resumes the outstanding notes first", async () => {
		const noteIds: string[] = [];
		const handle = (url: URL) => {
			if (url.pathname === "/incidents") {
				const offset = Number(url.searchParams.get("offset"));
				return page(
					Array.from({ length: 25 }, (_, index) => incident(`i-${offset + index}`)),
					offset,
					25,
					offset < 100,
				);
			}
			if (url.pathname.endsWith("/notes")) {
				noteIds.push(url.pathname);
				return ok({ notes: [] });
			}
			return unexpected(url);
		};
		const first = setup(handle);
		const partial = await sync(first.context);
		expect(partial.complete).toBe(false);
		expect(partial.observations.map(({ sourceKey }) => sourceKey)).toEqual(
			Array.from({ length: 125 }, (_, index) => key(`i-${index}`)),
		);
		expect(first.request).toHaveBeenCalledTimes(108);
		expect(noteIds).toHaveLength(102);
		await sync(
			setup(handle, { cursor: partial.cursor, keys: partial.observations.map(({ sourceKey }) => sourceKey) })
				.context,
		);
		expect(noteIds.slice(0, 125)).toEqual(Array.from({ length: 125 }, (_, index) => `/incidents/i-${index}/notes`));
	});

	it("does not confuse an invalid offset response with a complete read", async () => {
		const { context } = setup((url) =>
			url.pathname === "/incidents" ? page([incident("invalid")], 7) : unexpected(url),
		);
		const result = await sync(context);
		expect(result).toMatchObject({
			complete: false,
			observations: [],
			closedKeys: [],
			outOfScopeKeys: [],
			warning: expect.stringContaining("pagination"),
		});
	});

	it("versions meaningful incident changes and bounded notes, ignoring log churn for version and attention", async () => {
		let revision = 0;
		const { context } = setup((url) =>
			url.pathname === "/incidents"
				? page([
						incident("mine", {
							updated_at: new Date(NOW + revision * 1000).toISOString(),
							priority: { id: revision >= 4 ? "p1" : "p2" },
							status: revision === 5 ? "acknowledged" : "triggered",
						}),
					])
				: ok({
						notes: [
							...Array.from({ length: 12 }, (_, i) => ({
								id: i === 11 && revision >= 2 ? "new-latest" : `n-${i}`,
								created_at: new Date(NOW + 1000 * i).toISOString(),
								content: `version ${revision}`.padEnd(5000),
							})),
							...(revision >= 3
								? [{ id: "old", created_at: new Date(NOW - 1000).toISOString(), content: "An older note" }]
								: []),
						],
					}),
		);
		const [original] = (await sync(context)).observations;
		expect(original?.messages).toHaveLength(10);
		expect(original?.messages[0]).toMatchObject({ id: "n-2" });
		expect(original?.messages[0]?.text).toHaveLength(4000);
		revision++;
		const [logOnly] = (await sync(context)).observations;
		expect(logOnly?.sourceVersion).toBe(original?.sourceVersion);
		expect(logOnly?.sourceUpdatedAt).toBe(original?.sourceUpdatedAt);
		let previous = logOnly;
		for (revision = 2; revision <= 5; revision++) {
			const [changed] = (await sync(context)).observations;
			expect(changed?.sourceVersion).not.toBe(previous?.sourceVersion);
			if (revision < 5) expect(changed?.attentionVersion).toBe(previous?.attentionVersion);
			else expect(changed?.attentionVersion).not.toBe(previous?.attentionVersion);
			previous = changed;
		}
	});

	it("watches current and future shifts and closes a known shift after its end, not on disappearance", async () => {
		const shiftKey = "pagerduty:oncall:schedule:2026-07-06T12:00:00.000Z";
		const thisShift = { schedule: { id: "schedule", summary: "ACME primary" }, user: alice, start, end };
		const nextShift = { ...thisShift, start: "2026-07-07T12:00:00Z", end: "2026-07-07T16:00:00Z" };
		const watch = { assignedToMe: false, onCallShifts: true };
		const handle = (url: URL) => {
			expect(url.pathname).toBe("/oncalls");
			expect(url.searchParams.get("user_ids[]")).toBe("alice");
			expect(url.searchParams.get("since")).toBe("2026-07-06T12:00:00.000Z");
			expect(url.searchParams.get("until")).toBe("2026-07-13T12:00:00.000Z");
			return url.searchParams.get("offset") === "0"
				? ok({ oncalls: [thisShift], limit: 1, offset: 0, more: true })
				: ok({ oncalls: [nextShift], limit: 1, offset: 1, more: false });
		};
		const initial = await sync(setup(handle, { watch }).context);
		expect(initial.observations).toMatchObject([
			{
				sourceKey: shiftKey,
				kind: "oncall_shift",
				suggestedState: "watching",
				facet: { status: "on_call", shiftStart: NOW, shiftEnd: Date.parse(end), scheduleName: "ACME primary" },
			},
			{ facet: { status: "upcoming" } },
		]);
		const absent = () => ok({ oncalls: [], limit: 25, offset: 0, more: false });
		const before = await sync(
			setup(absent, { watch, now: NOW + 1, cursor: initial.cursor, keys: [shiftKey] }).context,
		);
		expect(before.closedKeys).toEqual([]);
		const after = await sync(
			setup(absent, { watch, now: Date.parse(end), cursor: before.cursor, keys: [shiftKey] }).context,
		);
		expect(after.closedKeys).toEqual([shiftKey]);
		expect(after.observations).toMatchObject([
			{
				sourceKey: shiftKey,
				sourceClosed: true,
				facet: { status: "ended", shiftStart: NOW, shiftEnd: Date.parse(end), scheduleName: "ACME primary" },
			},
		]);
		const facet = initial.observations[0]?.facet;
		if (facet?.source !== "pagerduty") throw new Error("Missing on-call facet");
		expect(shiftStatusAt(facet, NOW - 1)).toBe("upcoming");
		expect(shiftStatusAt(facet, NOW)).toBe("on_call");
		expect(shiftStatusAt(facet, Date.parse(end))).toBe("ended");
	});
});
