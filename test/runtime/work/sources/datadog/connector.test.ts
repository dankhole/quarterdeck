import { describe, expect, it, vi } from "vitest";
import {
	type WorkDatadogSite,
	workDatadogFacetSchema,
	workDatadogSiteSchema,
	workProfileSettingsSchema,
} from "../../../../../src/core/api/work.js";
import { createDatadogSourceConnector } from "../../../../../src/work/sources/datadog/index.js";
import type {
	WorkCredentialReadResult,
	WorkHttpRequest,
	WorkHttpResult,
	WorkSourceContext,
} from "../../../../../src/work/types.js";
import { reconcileWorkItems, setItemState } from "../../../../../src/work/work-items.js";
import type { WorkProfileFiles } from "../../../../../src/work/work-store.js";

const connector = createDatadogSourceConnector();
const SEARCH = "/api/v1/monitor/search";
const NOW = 1_800_000_000_000;
const key = (id: number) => `datadog:monitor:${id}`;

function ok(body: unknown): WorkHttpResult {
	return { kind: "ok", body, headers: {}, status: 200 };
}

function httpError(status: number, headers = {}): WorkHttpResult {
	return { kind: "http_error", body: { error: "Do not expose the response body" }, headers, status };
}

function page(
	page: number,
	pageCount: number,
	monitors: ({ id: number; muted?: boolean; last_triggered_ts?: number } | number)[],
) {
	return ok({
		metadata: { page, page_count: pageCount },
		monitors: monitors.map((row) => (typeof row === "number" ? { id: row } : row)),
	});
}

function monitor(id: number, fields: Record<string, unknown> = {}) {
	return ok({
		id,
		name: `ACME Monitor ${id}`,
		message: "Check the queue depth @alice@example.com",
		type: "query alert",
		query: "avg(last_5m):avg:example.queue.depth{env:qa} > 5",
		tags: ["team:example"],
		priority: 2,
		overall_state: "Alert",
		...fields,
	});
}

function setup(
	handle: (url: URL) => WorkHttpResult,
	options: {
		watch?: unknown;
		cursor?: unknown;
		open?: number[];
		now?: number;
		site?: WorkDatadogSite | null;
		apiOrigin?: string;
		missing?: string;
	} = {},
) {
	const signal = new AbortController().signal;
	const read = vi.fn(async (slot: string): Promise<WorkCredentialReadResult> => {
		if (slot === options.missing) return { status: "missing" };
		if (slot === "datadog_api") return { status: "found", secret: "example-api-key" };
		if (slot === "datadog_app") return { status: "found", secret: "example-application-key" };
		throw new Error(`Unexpected credential slot: ${slot}`);
	});
	const request = vi.fn(async (request: WorkHttpRequest) => {
		expect(request.method).toBe("GET");
		expect(request.signal).toBe(signal);
		expect(request.headers).toMatchObject({
			"DD-API-KEY": "example-api-key",
			"DD-APPLICATION-KEY": "example-application-key",
		});
		const url = new URL(request.url);
		expect(url.origin).toBe(options.apiOrigin ?? "https://api.datadoghq.com");
		return handle(url);
	});
	const context: WorkSourceContext = {
		profile: workProfileSettingsSchema.parse({
			id: "example",
			name: "Work profile",
			createdAt: 0,
			updatedAt: 0,
			connections: { datadog: options.site === null ? null : { site: options.site ?? "datadoghq.com" } },
			watch: { datadog: options.watch ?? {} },
		}),
		credentials: { read },
		http: { request },
		signal,
		now: () => options.now ?? NOW,
		cursor: options.cursor ?? null,
		openSourceKeys: options.open?.map(key) ?? [],
		lookbackSince: NOW - 48 * 3600_000,
	};
	return { context, request, read };
}

async function sync(context: WorkSourceContext) {
	const reply = await connector.sync(context);
	if (!reply.ok) throw new Error(reply.failure.message);
	return reply.result;
}

function unexpected(url: URL): never {
	throw new Error(`Unexpected Datadog fixture request: ${url.pathname}${url.search}`);
}

const group = (status: string, last_triggered_ts = NOW / 1000) => ({ status, last_triggered_ts });

describe("Datadog Work connection", () => {
	it("validates both configured credentials and reports the account when available", async () => {
		const { context, read, request } = setup((url) => {
			if (url.pathname === "/api/v1/validate") return ok({ valid: true });
			if (url.pathname === "/api/v1/monitor") {
				expect([...url.searchParams]).toEqual([["page_size", "1"]]);
				return ok([]);
			}
			if (url.pathname === "/api/v2/current_user")
				return ok({ data: { id: "alice", attributes: { name: "Alice", email: "alice@example.com" } } });
			return unexpected(url);
		});
		expect(connector.isConfigured(context.profile)).toBe(true);
		expect(await connector.testConnection(context, "datadog_api")).toEqual({
			ok: true,
			identity: "Alice",
			message: "Connected to Datadog.",
		});
		expect(read.mock.calls.map(([slot]) => slot)).toEqual(["datadog_api", "datadog_app"]);
		expect(request.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
			"/api/v1/validate",
			"/api/v1/monitor",
			"/api/v2/current_user",
		]);
	});

	it("treats identity permission as optional but does not accept failed key validation", async () => {
		const valid = setup((url) => {
			if (url.pathname === "/api/v1/validate") return ok({ valid: true });
			if (url.pathname === "/api/v1/monitor") return ok([]);
			if (url.pathname === "/api/v2/current_user") return httpError(403);
			return unexpected(url);
		});
		expect(await connector.testConnection(valid.context, "datadog_app")).toMatchObject({ ok: true, identity: null });
		const invalid = setup((url) => (url.pathname === "/api/v1/validate" ? ok({ valid: false }) : unexpected(url)));
		expect(await connector.testConnection(invalid.context, "datadog_api")).toMatchObject({
			ok: false,
			identity: null,
		});
		expect(invalid.request).toHaveBeenCalledTimes(1);
	});

	it("fails when the saved application key cannot read monitors, without looking up identity", async () => {
		const { context, request } = setup((url) => {
			if (url.pathname === "/api/v1/validate") return ok({ valid: true });
			if (url.pathname === "/api/v1/monitor") return httpError(403);
			return unexpected(url);
		});
		expect(await connector.testConnection(context, "datadog_app")).toEqual({
			ok: false,
			message: "The application key can't read monitors (needs monitors_read).",
			identity: null,
		});
		expect(request).toHaveBeenCalledTimes(2);
	});

	it("does not issue requests without both credentials or a configured, allowlisted site", async () => {
		const missing = setup(unexpected, { missing: "datadog_app" });
		expect(await connector.sync(missing.context)).toMatchObject({ ok: false, failure: { kind: "auth_required" } });
		expect(missing.request).not.toHaveBeenCalled();
		expect(workDatadogSiteSchema.safeParse("example.com").success).toBe(false);
		const unconfigured = setup(unexpected, { site: null });
		expect(connector.isConfigured(unconfigured.context.profile)).toBe(false);
		expect(await connector.sync(unconfigured.context)).toMatchObject({ ok: false, failure: { kind: "error" } });
		expect(unconfigured.read).not.toHaveBeenCalled();
	});
});

describe("Datadog Work monitor sync", () => {
	it.each<WorkDatadogSite>(["us3.datadoghq.com", "us5.datadoghq.com", "ap1.datadoghq.com", "ap2.datadoghq.com"])(
		"uses the regional web origin without an app prefix for %s",
		async (site) => {
			const { context } = setup((url) => (url.pathname === SEARCH ? page(0, 1, [15]) : monitor(15)), {
				site,
				apiOrigin: `https://api.${site}`,
			});
			expect((await sync(context)).observations[0].url).toBe(`https://${site}/monitors/15`);
		},
	);

	it("combines filters, follows pages, enriches monitors and skips muted rows by default", async () => {
		const { context } = setup(
			(url) => {
				if (url.pathname === SEARCH) {
					expect(url.searchParams.get("query")).toBe(
						'(status:Alert OR status:Warn OR status:"No Data") AND (tag:"team:example" OR tag:"env:qa") AND (type:metric OR type:service)',
					);
					return url.searchParams.get("page") === "0"
						? page(0, 2, [17, { id: 18, muted: true }])
						: page(1, 2, [{ id: 19, last_triggered_ts: NOW / 1000 }]);
				}
				expect(url.searchParams.get("group_states")).toBe("all");
				if (url.pathname.endsWith("/17"))
					return monitor(17, {
						state: { groups: { "host:acme-web": group("Alert"), "host:acme-api": group("OK") } },
					});
				if (url.pathname.endsWith("/19")) return monitor(19, { overall_state: "no_data", priority: 4 });
				return unexpected(url);
			},
			{
				watch: {
					monitorTags: ["team:example", "env:qa"],
					states: ["Alert", "Warn", "No Data"],
					query: "type:metric OR type:service",
				},
			},
		);
		const result = await sync(context);
		expect(result.complete).toBe(true);
		expect(result.observations).toMatchObject([
			{
				sourceKey: key(17),
				kind: "monitor_alert",
				url: "https://app.datadoghq.com/monitors/17",
				suggestedState: "needs_you",
				facet: {
					state: "Alert",
					priority: 2,
					lastTriggeredAt: NOW,
					groups: [{ name: "host:acme-web", status: "Alert" }],
				},
				body: expect.stringContaining("@alice@example.com\n\nQuery:"),
			},
			{
				sourceKey: key(19),
				suggestedState: "watching",
				facet: { state: "No Data", priority: 4, lastTriggeredAt: NOW },
			},
		]);
		for (const observation of result.observations) workDatadogFacetSchema.parse(observation.facet);
	});

	it("applies the unprioritized policy independently of the threshold for numbered priorities", async () => {
		const handle = (url: URL) => {
			if (url.pathname === SEARCH) return page(0, 1, [{ id: 21, muted: true }, 22]);
			if (url.pathname.endsWith("/21")) return monitor(21, { priority: null });
			if (url.pathname.endsWith("/22")) return monitor(22, { priority: 5 });
			return unexpected(url);
		};
		const defaults = await sync(setup(handle, { watch: { includeMuted: true } }).context);
		expect(defaults.observations).toMatchObject([
			{ suggestedState: "needs_you", facet: { muted: true, priority: null } },
			{ suggestedState: "watching", facet: { priority: 5 } },
		]);
		const explicit = await sync(
			setup(handle, {
				watch: { includeMuted: true, unprioritized: "watching", needsYouMaxPriority: null },
			}).context,
		);
		expect(explicit.observations).toMatchObject([
			{ suggestedState: "watching", facet: { muted: true, priority: null } },
			{ suggestedState: "needs_you", facet: { priority: 5 } },
		]);
	});

	it("closes only positively recovered monitors and reports exclusions only after a complete scan", async () => {
		const { context } = setup(
			(url) => {
				if (url.pathname === SEARCH) return page(0, 1, []);
				if (url.pathname.endsWith("/30")) return monitor(30, { overall_state: "OK" });
				if (url.pathname.endsWith("/31")) return httpError(404);
				if (url.pathname.endsWith("/32")) return monitor(32, { overall_state: "No Data" });
				return unexpected(url);
			},
			{ open: [30, 31, 32] },
		);
		const result = await sync(context);
		expect(result).toMatchObject({ complete: true, closedKeys: [key(30)], outOfScopeKeys: [key(32)] });
		expect(result.observations).toMatchObject([
			{ sourceKey: key(30), facet: { state: "OK" }, sourceClosed: true, suggestedState: "watching" },
		]);
	});

	it("keeps versions stable for group severity flaps, routine evaluations and groups resolving", async () => {
		async function observe(fields: Record<string, unknown>, cursor?: unknown) {
			const { context } = setup((url) => (url.pathname === SEARCH ? page(0, 1, [40]) : monitor(40, fields)), {
				cursor,
				open: [40],
			});
			const result = await sync(context);
			return { cursor: result.cursor, item: result.observations[0] };
		}
		const a = group("Alert");
		const b = group("Warn");
		const first = await observe({ state: { groups: { a, b } } });
		const evaluated = await observe(
			{ last_triggered_ts: NOW / 1000 + 5, state: { groups: { b: group("Alert", NOW / 1000 + 5), a } } },
			first.cursor,
		);
		const resolved = await observe({ state: { groups: { a, b: group("OK") } } }, evaluated.cursor);
		const newGroup = await observe({ state: { groups: { a, b } } }, resolved.cursor);
		expect(evaluated.item.facet).toMatchObject({
			groups: [
				{ name: "a", status: "Alert" },
				{ name: "b", status: "Alert" },
			],
		});
		for (const { item } of [evaluated, resolved]) {
			expect(item.sourceVersion).toBe(first.item.sourceVersion);
			expect(item.attentionVersion).toBe(first.item.attentionVersion);
		}
		expect(newGroup.item.sourceVersion).not.toBe(resolved.item.sourceVersion);
		expect(newGroup.item.attentionVersion).not.toBe(resolved.item.attentionVersion);
	});

	it.each(["Warn", "No Data"] as const)(
		"advances attention for %s → Alert, but not the downgrade back",
		async (state) => {
			async function observe(overall_state: string, cursor?: unknown) {
				return sync(
					setup((url) => (url.pathname === SEARCH ? page(0, 1, [41]) : monitor(41, { overall_state })), {
						cursor,
						open: [41],
						watch: { states: ["Alert", "Warn", "No Data"] },
					}).context,
				);
			}
			const first = await observe(state);
			const alerting = await observe("Alert", first.cursor);
			const downgraded = await observe(state, alerting.cursor);
			expect(alerting.observations[0].attentionVersion).not.toBe(first.observations[0].attentionVersion);
			expect(downgraded.observations[0].attentionVersion).toBe(alerting.observations[0].attentionVersion);
			expect(downgraded.observations[0].sourceVersion).not.toBe(alerting.observations[0].sourceVersion);
		},
	);

	it("brings a Done item back when its priority crosses into Needs you", async () => {
		const data: WorkProfileFiles = {
			items: { revision: 0, records: [], dispositions: [] },
			content: [],
			reviews: null,
			suggestions: [],
			queue: { queued: 0, active: 0 },
			credentials: null,
			actions: [],
			cursors: { sources: {}, credentialSlots: [], notifications: [] },
			costs: [],
		};
		let now = NOW;
		async function observe(priority: number, cursor?: unknown) {
			const { context } = setup((url) => (url.pathname === SEARCH ? page(0, 1, [42]) : monitor(42, { priority })), {
				cursor,
				open: [42],
				now: ++now,
			});
			const result = await sync(context);
			reconcileWorkItems(data, context.profile, "datadog", result, context.now());
			return result;
		}
		const first = await observe(3);
		expect(data.items.records[0].item.state).toBe("watching");
		setItemState(data.items.records[0], "done", "user", ++now);
		const stillWatching = await observe(4, first.cursor);
		expect(data.items.records[0].item.state).toBe("done");
		const escalated = await observe(1, stillWatching.cursor);
		expect(data.items.records[0].item).toMatchObject({ state: "needs_you", stateSource: "rule", unread: true });
		setItemState(data.items.records[0], "done", "user", ++now);
		const stillNeedsYou = await observe(2, escalated.cursor);
		expect(stillNeedsYou.observations[0].attentionVersion).toBe(escalated.observations[0].attentionVersion);
		expect(data.items.records[0].item.state).toBe("done");
	});

	it("bounds text and groups without treating a removal from a large monitor as new attention", async () => {
		const entries = Array.from(
			{ length: 201 },
			(_, index) => [`host:acme-${String(index).padStart(3, "0")}`, group("Alert")] as const,
		);
		const handle = (groups: typeof entries) => (url: URL) =>
			url.pathname === SEARCH
				? page(0, 1, [46])
				: monitor(46, {
						message: "x".repeat(50_000),
						query: "example.queue.depth",
						state: { groups: Object.fromEntries(groups) },
					});
		const first = await sync(setup(handle(entries)).context);
		const observation = first.observations[0];
		expect(workDatadogFacetSchema.parse(observation.facet).groups).toHaveLength(50);
		expect(observation.body?.length).toBeLessThan(16_000);
		expect(observation.body).toMatch(/Query: example\.queue\.depth$/);
		const next = await sync(setup(handle(entries.slice(1)), { open: [46], cursor: first.cursor }).context);
		expect(next.observations[0].attentionVersion).toBe(observation.attentionVersion);
	});

	it.each([429, 403])("persists observations and does not declare scope changes on HTTP %d", async (status) => {
		const limited = setup(
			(url) => {
				if (url.pathname === SEARCH) return page(0, 1, [50, 51]);
				if (url.pathname.endsWith("/50")) return monitor(50);
				if (url.pathname.endsWith("/51")) return httpError(status, { "X-RateLimit-Reset": "17" });
				return unexpected(url);
			},
			{ open: [52] },
		);
		const failure = await connector.sync(limited.context);
		if (failure.ok) throw new Error("Expected a partial failure");
		expect(failure.failure).toMatchObject(
			status === 429 ? { kind: "rate_limited", retryAfterMs: 17_000 } : { kind: "auth_required" },
		);
		expect(failure.failure.message).not.toContain("Do not expose");
		expect(failure.partialResult).toMatchObject({
			complete: false,
			observations: [{ sourceKey: key(50) }],
			closedKeys: [],
			outOfScopeKeys: [],
		});
		const resumed = setup(
			(url) => {
				if (url.pathname === SEARCH) return page(0, 1, [50, 51]);
				if (url.pathname.endsWith("/50")) return monitor(50);
				if (url.pathname.endsWith("/51")) return monitor(51);
				if (url.pathname.endsWith("/52")) return monitor(52, { overall_state: "OK" });
				return unexpected(url);
			},
			{ cursor: failure.partialResult?.cursor, open: [50, 52], now: NOW + 1_000 },
		);
		const result = await sync(resumed.context);
		expect(result).toMatchObject({ complete: true, closedKeys: [key(52)] });
		expect(result.observations[0].attentionVersion).toBe(failure.partialResult?.observations[0].attentionVersion);
	});

	it("resumes at the next search page when it reaches its request budget", async () => {
		const pages: number[] = [];
		const handle = (url: URL) => {
			if (url.pathname === SEARCH) {
				const index = Number(url.searchParams.get("page"));
				pages.push(index);
				expect(url.searchParams.get("per_page")).toBe("20");
				return page(
					index,
					5,
					Array.from({ length: 20 }, (_, offset) => index * 20 + offset + 1),
				);
			}
			return monitor(Number(url.pathname.split("/").at(-1)));
		};
		const first = setup(handle);
		const partial = await sync(first.context);
		expect(partial.complete).toBe(false);
		expect(partial.observations).toHaveLength(80);
		expect(first.request).toHaveBeenCalledTimes(84);
		const second = setup(handle, {
			cursor: partial.cursor,
			open: Array.from({ length: 80 }, (_, index) => index + 1),
		});
		const complete = await sync(second.context);
		expect(complete.complete).toBe(true);
		expect(complete.observations).toHaveLength(20);
		expect(pages).toEqual([0, 1, 2, 3, 4]);
	});

	it("resumes verification without redoing search and defers scope changes until then", async () => {
		const open = Array.from({ length: 100 }, (_, index) => index + 1);
		const handle = (url: URL) =>
			url.pathname === SEARCH ? page(0, 0, []) : monitor(Number(url.pathname.split("/").at(-1)));
		const first = setup(handle, { open });
		const partial = await sync(first.context);
		expect(partial).toMatchObject({ complete: false, outOfScopeKeys: [] });
		expect(first.request).toHaveBeenCalledTimes(100);
		const second = setup(handle, { cursor: partial.cursor, open });
		const complete = await sync(second.context);
		expect(complete.complete).toBe(true);
		expect(complete.outOfScopeKeys).toEqual(open.map(key));
		expect(second.request).toHaveBeenCalledTimes(1);
	});

	it("does not treat a repeated search page as a complete scan", async () => {
		const { context } = setup((url) =>
			url.pathname === SEARCH ? page(Number(url.searchParams.get("page")), 2, [1]) : monitor(1),
		);
		const result = await connector.sync(context);
		expect(result).toMatchObject({
			ok: false,
			failure: { kind: "error", message: expect.stringContaining("pagination") },
			partialResult: { complete: false, observations: [{ sourceKey: key(1) }], closedKeys: [], outOfScopeKeys: [] },
		});
	});
});
