import { describe, expect, it, vi } from "vitest";
import { workOutlookFacetSchema, workProfileSettingsSchema } from "../../../../../src/core/api/work.js";
import { meetingPhaseAt } from "../../../../../src/work/sources/outlook/calendar.js";
import { createOutlookSourceConnector } from "../../../../../src/work/sources/outlook/index.js";
import type {
	WorkCredentialReadResult,
	WorkHttpRequest,
	WorkHttpResult,
	WorkSourceContext,
} from "../../../../../src/work/types.js";

const GRAPH = "https://graph.microsoft.com";
const INBOX = "/v1.0/me/mailFolders/inbox/messages";
const CALENDAR = "/v1.0/me/calendarView";
const NOW = Date.parse("2026-06-15T16:00:00Z");
const HOUR = 3_600_000;
const MINUTE = 60_000;
const ME = { id: "alice-id", userPrincipalName: "alice@example.com", mail: "alias@example.com" };
const FLAG_FILTER = "flag/flagStatus eq 'flagged'";
const SOURCE = createOutlookSourceConnector();
const RELEASE_WATCH = { id: "release", name: "Release updates", subjectContains: ["  Release "], state: "watching" };
const ALICE_NEEDS = { id: "bob", name: "Mail from Bob", fromContains: ["BOB@EXAMPLE.COM"], state: "needs_you" };
let profileNumber = 0;

function ok(body: unknown): WorkHttpResult {
	return { kind: "ok", status: 200, body, headers: {} };
}

function problem(status: number, headers: Record<string, string> = {}): WorkHttpResult {
	return { kind: "http_error", status, headers, body: { error: { message: "provider private content" } } };
}

function party(address: string, name?: string) {
	return { emailAddress: { address, name } };
}

function message(id: string, conversationId: string, fields: Record<string, unknown> = {}) {
	return {
		id,
		conversationId,
		subject: "ACME release update",
		from: party("bob@example.com", "Bob"),
		receivedDateTime: new Date(NOW - HOUR).toISOString(),
		importance: "high",
		isRead: false,
		flag: { flagStatus: "notFlagged" },
		categories: ["ACME"],
		bodyPreview: "Preview text",
		webLink: "https://outlook.example.com/message?id=1",
		...fields,
	};
}

function event(id: string, start: number, end: number, fields: Record<string, unknown> = {}) {
	const time = (ms: number) => ({
		dateTime: new Date(ms).toISOString().replace(".000Z", ".0000000"),
		timeZone: "UTC",
	});
	return {
		id,
		subject: "ACME planning",
		start: time(start),
		end: time(end),
		organizer: party("bob@example.com", "Bob"),
		attendees: [party("ALIAS@example.com"), party("bob@example.com")],
		responseStatus: { response: "tentativelyAccepted" },
		onlineMeeting: { joinUrl: "https://meet.example.com/acme" },
		location: { displayName: "Conference room" },
		bodyPreview: "Bring release notes",
		webLink: "https://outlook.example.com/acme",
		...fields,
	};
}

function setup(
	handleGraph: (url: URL, request: WorkHttpRequest) => WorkHttpResult,
	options: {
		watch?: Record<string, unknown>;
		openSourceKeys?: string[];
		rotate?: boolean;
		account?: string;
		verifiedAccountId?: string;
		identity?: typeof ME;
		refresh?: (secret: string) => WorkHttpResult;
	} = {},
) {
	const profile = workProfileSettingsSchema.parse({
		id: `outlook-profile-${++profileNumber}`,
		name: "Outlook Work",
		createdAt: 0,
		updatedAt: 0,
		connections: {
			outlook: {
				clientId: "acme-app",
				tenantId: "example.com",
				account: options.account ?? "alice@example.com",
				verifiedAccountId: options.verifiedAccountId,
			},
		},
		watch: {
			outlook: { calendar: false, flagged: false, mailRules: [RELEASE_WATCH, ALICE_NEEDS], ...options.watch },
		},
	});
	let now = NOW;
	let secret = "example-refresh";
	const signal = new AbortController().signal;
	const read = vi.fn(async (): Promise<WorkCredentialReadResult> => ({ status: "found", secret }));
	const rotate = vi.fn(async (_slot: "outlook", replacement: string) => {
		secret = replacement;
		return { ok: true };
	});
	const refresh = vi.fn(
		(value: string) => options.refresh?.(value) ?? ok({ access_token: "example-access", expires_in: 3600 }),
	);
	const request = vi.fn(async (request: WorkHttpRequest) => {
		expect(request.signal).toBe(signal);
		if (request.method === "POST") {
			expect(request.url).toBe("https://login.microsoftonline.com/example.com/oauth2/v2.0/token");
			expect(request.form).toMatchObject({
				grant_type: "refresh_token",
				client_id: "acme-app",
				refresh_token: secret,
			});
			return refresh(secret);
		}
		const url = new URL(request.url);
		expect(request.method).toBe("GET");
		expect(url.origin).toBe(GRAPH);
		expect(request.headers?.Authorization).toMatch(/^Bearer example-access(?:-renewed)?$/);
		if (url.pathname === "/v1.0/me") return ok(options.identity ?? ME);
		return handleGraph(url, request);
	});
	const context: WorkSourceContext = {
		profile,
		http: { request },
		credentials: { read, ...(options.rotate ? { rotate } : {}) },
		signal,
		now: () => now,
		cursor: null,
		lookbackSince: NOW - 2 * HOUR,
		openSourceKeys: options.openSourceKeys ?? [],
	};
	return {
		context,
		request,
		read,
		rotate,
		refresh,
		time: (at: number) => {
			now = at;
		},
		replaceToken: (value: string) => {
			secret = value;
		},
	};
}

async function sync(context: WorkSourceContext) {
	const result = await SOURCE.sync(context);
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.failure.message);
	for (const observation of result.result.observations) workOutlookFacetSchema.parse(observation.facet);
	return result.result;
}

function unexpected(url: URL): never {
	throw new Error(`Unexpected Graph fixture request: ${url.pathname}${url.search}`);
}

describe("Outlook inbox", () => {
	it("pages recent mail, takes the highest-priority message per conversation, and only loads bounded plain-text bodies for matched mail", async () => {
		const bodyRequests: string[] = [];
		const { context } = setup(
			(url, request) => {
				if (url.pathname === INBOX && url.searchParams.get("$filter") === FLAG_FILTER) return ok({ value: [] });
				if (url.pathname === INBOX && !url.searchParams.has("$skiptoken")) {
					expect(url.searchParams.get("$select")?.split(",")).toEqual([
						"id",
						"conversationId",
						"subject",
						"from",
						"sender",
						"receivedDateTime",
						"importance",
						"isRead",
						"flag",
						"categories",
						"bodyPreview",
						"webLink",
					]);
					expect(url.searchParams.get("$filter")).toBe(
						`receivedDateTime ge ${new Date(NOW - 2 * HOUR).toISOString()}`,
					);
					expect(url.searchParams.get("$top")).toBe("50");
					return ok({
						value: [
							message("newer", "release", {
								from: party("sender@example.com"),
								receivedDateTime: new Date(NOW - MINUTE).toISOString(),
							}),
							message("read", "read", { isRead: true }),
							message("irrelevant", "unflagged", {
								subject: "FYI",
								from: party("sender@example.com"),
								flag: { flagStatus: "complete" },
							}),
						],
						"@odata.nextLink": `${GRAPH}${INBOX}?$skiptoken=page2`,
					});
				}
				if (url.pathname === INBOX)
					return ok({
						value: [
							message("older-action", "release"),
							message("passive", "updates", {
								from: party("sender@example.com"),
								webLink: "javascript:alert(1)",
							}),
							message("flagged", "flagged", {
								from: party("sender@example.com"),
								subject: "Follow up",
								isRead: true,
								flag: { flagStatus: "flagged" },
							}),
							message("old", "old", { receivedDateTime: new Date(NOW - 48 * HOUR).toISOString() }),
						],
					});
				if (url.pathname.startsWith("/v1.0/me/messages/")) {
					expect(request.headers?.Prefer).toBe('outlook.body-content-type="text", IdType="ImmutableId"');
					expect(url.searchParams.get("$select")).toBe("uniqueBody");
					const id = url.pathname.split("/").at(-1) ?? "";
					bodyRequests.push(id);
					return ok({
						uniqueBody:
							id === "passive"
								? { contentType: "html", content: "<p>Unsafe HTML</p>" }
								: { contentType: "text", content: "a".repeat(20_000) },
					});
				}
				return unexpected(url);
			},
			{
				watch: { flagged: true },
				openSourceKeys: [
					"outlook:mail:read",
					"outlook:mail:unflagged",
					"outlook:mail:moved",
					"outlook:mail:release",
				],
			},
		);
		const result = await sync(context);
		const items = new Map(result.observations.map((observation) => [observation.sourceKey, observation]));
		expect(result.complete).toBe(true);
		expect(result.outOfScopeKeys).toEqual([]);
		expect(bodyRequests.sort()).toEqual(["flagged", "older-action", "passive"]);
		expect(items.get("outlook:mail:release")).toMatchObject({
			suggestedState: "needs_you",
			body: "a".repeat(16_000),
			facet: {
				source: "outlook",
				id: "older-action",
				matchedRuleId: "bob",
				importance: "high",
				from: { address: "bob@example.com" },
				categories: ["ACME"],
			},
		});
		expect(items.get("outlook:mail:flagged")).toMatchObject({
			suggestedState: "needs_you",
			facet: { flagged: true, isRead: true },
		});
		expect(items.get("outlook:mail:updates")).toMatchObject({
			suggestedState: "watching",
			body: "Preview text",
			url: null,
		});
	});

	it("finds older flags and only demotes tracked mail after confirming read, moved, or gone by message ID", async () => {
		let phase = 0;
		const olderFlag = message("old-flag", "old-flag", {
			isRead: true,
			flag: { flagStatus: "flagged" },
			receivedDateTime: new Date(NOW - 96 * HOUR).toISOString(),
		});
		const { context } = setup(
			(url, request) => {
				if (url.pathname === INBOX) {
					if (url.searchParams.get("$filter") === FLAG_FILTER) return ok({ value: phase > 0 ? [olderFlag] : [] });
					return ok({
						value:
							phase === 0
								? [
										message("keep", "keep"),
										message("read", "read"),
										message("moved", "moved"),
										message("gone", "gone"),
									]
								: [],
					});
				}
				if (url.pathname === "/v1.0/me/mailFolders/inbox") return ok({ id: "inbox-id" });
				if (url.pathname.startsWith("/v1.0/me/messages/")) {
					if (url.searchParams.get("$select") === "uniqueBody")
						return ok({ uniqueBody: { contentType: "text", content: "Detail" } });
					const fields = url.searchParams.get("$select")?.split(",");
					expect(fields).toEqual(expect.arrayContaining(["isRead", "flag", "parentFolderId"]));
					expect(request.headers?.Prefer).toBe('IdType="ImmutableId"');
					const id = url.pathname.split("/").at(-1) ?? "";
					if (id === "gone") return phase === 1 ? problem(503, { "Retry-After": "5" }) : problem(404);
					return ok(
						message(id, id, {
							parentFolderId: id === "moved" ? "other-folder-id" : "inbox-id",
							isRead: id === "read",
						}),
					);
				}
				return unexpected(url);
			},
			{ watch: { flagged: true } },
		);
		const first = await sync(context);
		const later = {
			...context,
			cursor: first.cursor,
			lookbackSince: NOW,
			openSourceKeys: [...first.observations.map((item) => item.sourceKey), "outlook:mail:unknown"],
		};
		phase = 1;
		const partial = await SOURCE.sync(later);
		expect(partial).toMatchObject({
			ok: false,
			failure: { kind: "rate_limited", retryAfterMs: 5000 },
			partialResult: { complete: false, outOfScopeKeys: [] },
		});
		if (partial.ok || !partial.partialResult) throw new Error("Missing partial scope verification");
		expect(partial.partialResult.observations.map((item) => item.sourceKey)).toEqual(
			expect.arrayContaining(["outlook:mail:keep", "outlook:mail:old-flag"]),
		);
		phase = 2;
		const second = await sync({
			...later,
			cursor: partial.partialResult.cursor,
			openSourceKeys: [...later.openSourceKeys, "outlook:mail:old-flag"],
		});
		expect(second.complete).toBe(true);
		expect(second.outOfScopeKeys?.sort()).toEqual(["outlook:mail:gone", "outlook:mail:moved", "outlook:mail:read"]);
	});

	it("keeps a previously matched older unread message ahead of new passive mail from the same conversation", async () => {
		let later = false;
		const { context } = setup((url) => {
			if (url.pathname === INBOX)
				return ok({
					value: later
						? [
								message("recent", "repeated", {
									from: party("other@example.com"),
									receivedDateTime: new Date(NOW).toISOString(),
								}),
							]
						: [message("action", "repeated")],
				});
			if (url.pathname === "/v1.0/me/mailFolders/inbox") return ok({ id: "inbox-id" });
			if (url.pathname === "/v1.0/me/messages/action") {
				if (url.searchParams.get("$select") === "uniqueBody")
					return ok({ uniqueBody: { contentType: "text", content: "Detail" } });
				return ok(message("action", "repeated", { parentFolderId: "inbox-id" }));
			}
			return unexpected(url);
		});
		const first = await sync(context);
		later = true;
		const second = await sync({
			...context,
			cursor: first.cursor,
			lookbackSince: NOW,
			openSourceKeys: ["outlook:mail:repeated"],
		});
		expect(second.observations).toMatchObject([
			{
				suggestedState: "needs_you",
				facet: { id: "action" },
				attentionVersion: first.observations[0].attentionVersion,
			},
		]);
	});

	it("does not change attention when clearing the newest flag changes the conversation's representative", async () => {
		let newestFlag = true;
		const old = message("older", "conversation", {
			isRead: true,
			flag: { flagStatus: "flagged" },
			receivedDateTime: new Date(NOW - 48 * HOUR).toISOString(),
		});
		const newer = message("newer", "conversation", {
			isRead: true,
			flag: { flagStatus: "flagged" },
			receivedDateTime: new Date(NOW - 24 * HOUR).toISOString(),
		});
		const { context } = setup(
			(url) => {
				if (url.pathname === INBOX)
					return ok({
						value: url.searchParams.get("$filter") === FLAG_FILTER ? (newestFlag ? [newer, old] : [old]) : [],
					});
				if (url.pathname.startsWith("/v1.0/me/messages/"))
					return ok({ uniqueBody: { contentType: "text", content: "Detail" } });
				return unexpected(url);
			},
			{ watch: { flagged: true } },
		);
		const first = await sync(context);
		const sourceKey = "outlook:mail:conversation";
		expect(first.observations).toMatchObject([{ sourceKey, facet: { id: "newer" } }]);
		newestFlag = false;
		const second = await sync({ ...context, cursor: first.cursor, openSourceKeys: [sourceKey] });
		expect(second.observations).toMatchObject([
			{ sourceKey, facet: { id: "older" }, attentionVersion: first.observations[0].attentionVersion },
		]);
		newestFlag = true;
		const third = await sync({ ...context, cursor: second.cursor, openSourceKeys: [sourceKey] });
		expect(third.observations[0].attentionVersion).not.toBe(first.observations[0].attentionVersion);
	});

	it("matches the actual sender address, not a display name, partial address, or lookalike domain", async () => {
		const { context } = setup(
			(url) => {
				if (url.pathname === INBOX)
					return ok({
						value: [
							message("delegated", "delegated", {
								from: party("owner@example.com", "Owner"),
								sender: party("Bob@notify.example.org", "Bob"),
							}),
							message("exact", "exact", { from: party("alice@example.com") }),
							message("display-name", "display-name", { from: party("other@example.com", "alice@example.com") }),
							message("partial-address", "partial-address", { from: party("not-alice@example.com") }),
							message("lookalike", "lookalike", { from: party("bob@notexample.org") }),
						],
					});
				if (url.pathname.startsWith("/v1.0/me/messages/"))
					return ok({ uniqueBody: { contentType: "text", content: "Detail" } });
				return unexpected(url);
			},
			{
				watch: {
					mailRules: [{ id: "senders", name: "Senders", fromContains: ["@example.org", "ALICE@example.com"] }],
				},
			},
		);
		const result = await sync(context);
		expect(result.observations).toMatchObject([
			{
				sourceKey: "outlook:mail:delegated",
				facet: {
					from: { address: "owner@example.com" },
					sender: { address: "Bob@notify.example.org" },
					externalSender: true,
					matchedRuleId: "senders",
				},
			},
			{
				sourceKey: "outlook:mail:exact",
				facet: {
					from: { address: "alice@example.com" },
					sender: null,
					externalSender: false,
					matchedRuleId: "senders",
				},
			},
		]);
	});

	it("resumes a throttled page without demoting or replacing matching conversations from previous pages", async () => {
		let throttled = true;
		const { context, request } = setup(
			(url) => {
				if (url.pathname === INBOX && url.searchParams.has("skip")) {
					if (throttled) return problem(429, { "Retry-After": "15" });
					return ok({
						value: [
							message("lower-rank", "saved", { from: party("sender@example.com") }),
							message("next", "new"),
						],
					});
				}
				if (url.pathname === INBOX)
					return ok({
						value: [message("newer", "saved", { flag: { flagStatus: "flagged" } })],
						"@odata.nextLink": `${GRAPH}${INBOX}?skip=2`,
					});
				if (url.pathname === "/v1.0/me/messages/next")
					return ok({ uniqueBody: { contentType: "text", content: "Next page detail" } });
				return unexpected(url);
			},
			{ openSourceKeys: ["outlook:mail:saved", "outlook:mail:no-longer-in-inbox"] },
		);
		const first = await SOURCE.sync(context);
		expect(first).toMatchObject({
			ok: false,
			failure: { kind: "rate_limited", retryAfterMs: 15_000 },
			partialResult: {
				complete: false,
				outOfScopeKeys: [],
				observations: [{ sourceKey: "outlook:mail:saved", body: "Preview text" }],
			},
		});
		if (first.ok || !first.partialResult) throw new Error("Missing partial read");
		throttled = false;
		request.mockClear();
		const result = await sync({ ...context, cursor: first.partialResult.cursor });
		expect(result).toMatchObject({
			complete: true,
			outOfScopeKeys: [],
			observations: [{ sourceKey: "outlook:mail:new", body: "Next page detail" }],
		});
		expect(
			request.mock.calls.map(([request]) => new URL(request.url)).filter((url) => url.pathname === INBOX),
		).toHaveLength(1);
	});

	it.each(["https://login.microsoftonline.com/example.com/", `${GRAPH}/v1.0/me/drive`, `${GRAPH}${INBOX}?loop=1`])(
		"never forwards a bearer token to an unrelated continuation or loops pages (%s)",
		async (nextLink) => {
			const { context, request } = setup(
				(url) => {
					if (url.pathname !== INBOX) return unexpected(url);
					return ok({ value: [], "@odata.nextLink": nextLink });
				},
				{ openSourceKeys: ["outlook:mail:old"] },
			);
			await expect(sync(context)).resolves.toMatchObject({ complete: false, outOfScopeKeys: [] });
			expect(
				request.mock.calls.every(
					([request]) => request.method === "POST" || [INBOX, "/v1.0/me"].includes(new URL(request.url).pathname),
				),
			).toBe(true);
			expect(request.mock.calls.filter(([request]) => new URL(request.url).searchParams.has("loop"))).toHaveLength(
				nextLink.endsWith("loop=1") ? 1 : 0,
			);
		},
	);

	it("bounds paging and body reads, resuming at the next page on a later check", async () => {
		const { context, request } = setup((url) => {
			if (url.pathname.startsWith("/v1.0/me/messages/"))
				return ok({ uniqueBody: { contentType: "text", content: "Detail" } });
			if (url.pathname !== INBOX) return unexpected(url);
			const page = Number(url.searchParams.get("page") ?? 1);
			return ok({
				value: [message(`${page}-a`, `${page}-a`), message(`${page}-b`, `${page}-b`)],
				"@odata.nextLink": page < 21 ? `${GRAPH}${INBOX}?page=${page + 1}` : null,
			});
		});
		const first = await sync(context);
		expect(first.complete).toBe(false);
		expect(first.observations).toHaveLength(40);
		expect(
			request.mock.calls.filter(([request]) => new URL(request.url).pathname.startsWith("/v1.0/me/messages/")),
		).toHaveLength(24);
		const next = await sync({
			...context,
			cursor: first.cursor,
			openSourceKeys: first.observations.map((entry) => entry.sourceKey),
		});
		expect(next).toMatchObject({ complete: true, outOfScopeKeys: [] });
		expect(next.observations.map((entry) => entry.sourceKey)).toEqual(["outlook:mail:21-a", "outlook:mail:21-b"]);
	});
});

describe("Outlook calendar", () => {
	it("paginates the lookahead, excludes declined and self-only events, enters prep on time, and closes a previously observed ended meeting", async () => {
		const startsSoon = NOW + 45 * MINUTE;
		const active = NOW - 15 * MINUTE;
		const nextKey = "outlook:event:acme-uid";
		const activeKey = "outlook:event:active-id";
		let later = false;
		const { context, time } = setup(
			(url, request) => {
				if (url.pathname !== CALENDAR) return unexpected(url);
				expect(request.headers?.Prefer).toBe('outlook.timezone="UTC", IdType="ImmutableId"');
				const upcoming = event("next-id", startsSoon, startsSoon + HOUR, {
					iCalUId: "acme-uid",
					onlineMeeting: { joinUrl: "http://meet.example.com/insecure" },
				});
				if (later || url.searchParams.has("next")) return ok({ value: [upcoming] });
				expect(url.searchParams.get("startDateTime")).toBe(new Date(NOW).toISOString());
				expect(url.searchParams.get("endDateTime")).toBe(new Date(NOW + 2 * HOUR).toISOString());
				return ok({
					value: [
						event("active-id", active, NOW + 10 * MINUTE),
						event("solo", NOW + MINUTE, NOW + HOUR, {
							attendees: [party("ALICE@example.com"), party("alias@example.com")],
						}),
						event("declined", NOW + MINUTE, NOW + HOUR, { responseStatus: { response: "declined" } }),
					],
					"@odata.nextLink": `${GRAPH}${CALENDAR}?next=2`,
				});
			},
			{ watch: { mail: false, calendar: true, calendarLookaheadHours: 2, prepMinutesBefore: 30 } },
		);
		const first = await sync(context);
		expect(first.complete).toBe(true);
		expect(first.observations).toMatchObject([
			{
				sourceKey: activeKey,
				kind: "meeting",
				suggestedState: "needs_you",
				facet: {
					onlineMeetingUrl: "https://meet.example.com/acme",
					attendeeCount: 1,
					responseStatus: "tentative",
					location: "Conference room",
				},
			},
			{
				sourceKey: nextKey,
				kind: "meeting",
				suggestedState: "watching",
				facet: { onlineMeetingUrl: null, start: startsSoon },
			},
		]);
		later = true;
		time(NOW + 15 * MINUTE);
		const repeat = await sync({ ...context, cursor: first.cursor, openSourceKeys: [activeKey, nextKey] });
		expect(repeat.closedKeys).toEqual([activeKey]);
		expect(repeat.outOfScopeKeys).toEqual([]);
		expect(repeat.observations).toMatchObject([{ sourceKey: nextKey, suggestedState: "needs_you" }]);
		expect(repeat.observations[0].attentionVersion).not.toEqual(first.observations[1].attentionVersion);
		const facet = workOutlookFacetSchema.parse(repeat.observations[0].facet);
		expect(meetingPhaseAt(facet, context.profile.watch.outlook, NOW + 15 * MINUTE)).toEqual({
			state: "needs_you",
			attentionVersion: repeat.observations[0].attentionVersion,
		});
		expect(meetingPhaseAt(facet, context.profile.watch.outlook, startsSoon + HOUR)).toEqual({
			state: "done",
			attentionVersion: "outlook-event-ended",
		});
	});

	it("filters all-day and free events by default, but always filters declined events", async () => {
		const { context } = setup(
			(url) => {
				if (url.pathname !== CALENDAR) return unexpected(url);
				expect(url.searchParams.get("$select")?.split(",")).toEqual(
					expect.arrayContaining(["isAllDay", "showAs", "isCancelled"]),
				);
				return ok({
					value: [
						event("all-day", NOW, NOW + HOUR, { isAllDay: true, showAs: "busy" }),
						event("free", NOW, NOW + HOUR, { isAllDay: false, showAs: "free" }),
						event("declined", NOW, NOW + HOUR, { responseStatus: { response: "declined" } }),
						event("cancelled", NOW, NOW + HOUR, { isCancelled: true }),
					],
				});
			},
			{ watch: { calendar: true, mail: false, skipSolo: false }, openSourceKeys: ["outlook:event:cancelled"] },
		);
		await expect(sync(context)).resolves.toMatchObject({
			complete: true,
			observations: [],
			closedKeys: ["outlook:event:cancelled"],
		});
		const profile = {
			...context.profile,
			watch: {
				...context.profile.watch,
				outlook: { ...context.profile.watch.outlook, skipAllDay: false, skipShowAsFree: false },
			},
		};
		const allowed = await sync({ ...context, profile });
		expect(allowed.observations).toMatchObject([
			{ sourceKey: "outlook:event:all-day", facet: { isAllDay: true, showAs: "busy" } },
			{ sourceKey: "outlook:event:free", facet: { isAllDay: false, showAs: "free" } },
		]);
	});

	it("keeps a recurring occurrence's key when its start and Graph event ID change", async () => {
		let moved = false;
		const originalStart = NOW + 20 * MINUTE;
		const { context } = setup(
			(url) => {
				if (url.pathname !== CALENDAR) return unexpected(url);
				const start = moved ? NOW + 45 * MINUTE : originalStart;
				const recurring = { iCalUId: "acme-recurring", seriesMasterId: "acme-series" };
				return ok({
					value: [
						event(moved ? "exception-id" : "occurrence-id", start, start + HOUR, {
							...recurring,
							type: moved ? "exception" : "occurrence",
							originalStart: new Date(originalStart).toISOString(),
						}),
						event("next-occurrence", NOW + 2 * HOUR, NOW + 3 * HOUR, {
							...recurring,
							type: "occurrence",
							originalStart: new Date(NOW + 2 * HOUR).toISOString(),
						}),
					],
				});
			},
			{ watch: { calendar: true, mail: false } },
		);
		const first = await sync(context);
		const keys = first.observations.map((item) => item.sourceKey);
		expect(new Set(keys).size).toBe(2);
		moved = true;
		const second = await sync({ ...context, cursor: first.cursor, openSourceKeys: keys });
		expect(second.observations.map((item) => item.sourceKey)).toEqual(keys);
		expect(second.observations[0]).toMatchObject({
			suggestedState: "watching",
			facet: { id: "exception-id", start: NOW + 45 * MINUTE },
		});
		expect(second.outOfScopeKeys).toEqual([]);
	});
});

describe("Outlook authorization", () => {
	it("rotates refresh tokens, caches by credential and profile, and renews an expired access token", async () => {
		const { context, refresh, read, rotate, time, replaceToken } = setup(unexpected, {
			rotate: true,
			refresh: () => ok({ access_token: "example-access", refresh_token: "example-rotated", expires_in: 3600 }),
		});
		await expect(SOURCE.testConnection(context, "outlook")).resolves.toMatchObject({
			ok: true,
			identity: "alice@example.com",
		});
		expect(rotate).toHaveBeenCalledExactlyOnceWith("outlook", "example-rotated", { signal: context.signal });
		await expect(SOURCE.testConnection(context, "outlook")).resolves.toMatchObject({ ok: true });
		expect(refresh.mock.calls).toEqual([["example-refresh"]]);
		time(NOW + HOUR);
		await SOURCE.testConnection(context, "outlook");
		expect(refresh.mock.calls).toEqual([["example-refresh"], ["example-rotated"]]);
		replaceToken("example-replacement");
		await SOURCE.testConnection(context, "outlook");
		expect(refresh).toHaveBeenLastCalledWith("example-replacement");
		expect(read).toHaveBeenCalledWith("outlook", { signal: context.signal });
		await SOURCE.testConnection({ ...context, profile: { ...context.profile, id: "isolated-profile" } }, "outlook");
		expect(refresh).toHaveBeenCalledTimes(4);
	});

	it("uses the access token when no credential rotation function is supplied", async () => {
		const { context, refresh } = setup(unexpected, {
			refresh: () => ok({ access_token: "example-access", refresh_token: "example-rotated", expires_in: 60 }),
		});
		await expect(SOURCE.testConnection(context, "outlook")).resolves.toMatchObject({ ok: true });
		await expect(SOURCE.testConnection(context, "outlook")).resolves.toMatchObject({ ok: true });
		expect(refresh).toHaveBeenCalledTimes(1);
	});

	it("rejects a different Graph identity before rotating credentials or collecting data", async () => {
		const { context, rotate } = setup(unexpected, {
			account: "bob@example.com",
			rotate: true,
			refresh: () => ok({ access_token: "example-access", refresh_token: "example-rotated", expires_in: 3600 }),
		});
		await expect(SOURCE.sync(context)).resolves.toMatchObject({ ok: false, failure: { kind: "auth_required" } });
		expect(rotate).not.toHaveBeenCalled();
	});

	it("refreshes once and retries a Graph request whose bearer token was rejected", async () => {
		let grants = 0;
		let inboxReads = 0;
		const { context, refresh } = setup(
			(url, request) => {
				if (url.pathname !== INBOX) return unexpected(url);
				inboxReads++;
				if (request.headers?.Authorization === "Bearer example-access") return problem(401);
				expect(request.headers?.Authorization).toBe("Bearer example-access-renewed");
				return ok({ value: [] });
			},
			{
				refresh: () =>
					ok({ access_token: ++grants === 1 ? "example-access" : "example-access-renewed", expires_in: 3600 }),
			},
		);
		await expect(sync(context)).resolves.toMatchObject({ complete: true });
		expect(inboxReads).toBe(2);
		expect(refresh).toHaveBeenCalledTimes(2);
	});

	it("uses the verified account ID even when the account label changes", async () => {
		const { context } = setup(unexpected, { account: "old-alice@example.com", verifiedAccountId: ME.id });
		await expect(SOURCE.testConnection(context, "outlook")).resolves.toMatchObject({
			ok: true,
			identity: ME.userPrincipalName,
		});
		const switched = setup(unexpected, { account: ME.userPrincipalName, verifiedAccountId: "bob-id" });
		await expect(SOURCE.testConnection(switched.context, "outlook")).resolves.toMatchObject({
			ok: false,
			message: expect.stringContaining("different account"),
		});
	});

	it.each(["mail", "calendar"] as const)(
		"returns a warning rather than stopping the other Outlook list when %s permissions fail",
		async (lane) => {
			const { context } = setup(
				(url) => {
					if (url.pathname === INBOX)
						return lane === "mail" ? problem(403) : ok({ value: [message("example", "work")] });
					if (url.pathname === CALENDAR)
						return lane === "calendar" ? problem(403) : ok({ value: [event("planning", NOW, NOW + HOUR)] });
					if (url.pathname.startsWith("/v1.0/me/messages/"))
						return ok({ uniqueBody: { contentType: "text", content: "Detail" } });
					return unexpected(url);
				},
				{ watch: { calendar: true } },
			);
			const result = await sync(context);
			expect(result).toMatchObject({
				complete: false,
				warning: expect.stringContaining(lane === "calendar" ? "Calendars.Read" : "Mail.Read"),
				outOfScopeKeys: [],
			});
			expect(result.observations.map((item) => item.kind)).toEqual([lane === "calendar" ? "mail" : "meeting"]);
		},
	);

	it.each([
		[401, {}, { kind: "auth_required" }],
		[503, { "Retry-After": "120" }, { kind: "rate_limited", retryAfterMs: 120_000 }],
	] as const)(
		"preserves mail observations and reports calendar HTTP %s without changing scope",
		async (status, headers, failure) => {
			const { context } = setup(
				(url) => {
					if (url.pathname === INBOX) return ok({ value: [message("example", "work")] });
					if (url.pathname === CALENDAR) return problem(status, headers);
					return unexpected(url);
				},
				{ watch: { calendar: true }, openSourceKeys: ["outlook:mail:still-open"] },
			);
			await expect(SOURCE.sync(context)).resolves.toMatchObject({
				ok: false,
				failure,
				partialResult: { complete: false, observations: [{ sourceKey: "outlook:mail:work" }], outOfScopeKeys: [] },
			});
		},
	);
});
