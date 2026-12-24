import { describe, expect, it, vi } from "vitest";
import {
	type WorkAction,
	type WorkActionPayload,
	workItemSchema,
	workProfileSettingsSchema,
} from "../../../../src/core/api/work.js";
import { createPagerDutyActionExecutor } from "../../../../src/work/actions/pagerduty.js";
import { hashWorkActionPayload } from "../../../../src/work/actions/payload-hash.js";
import type { WorkActionContext, WorkHttpClient, WorkHttpResult } from "../../../../src/work/types.js";

const executor = createPagerDutyActionExecutor();
const id = "incident-42";
const alice = { id: "alice", email: "Alice@example.com", summary: "Alice" };
const bob = { id: "bob", email: "bob@example.com", summary: "Bob" };
const acknowledge = { kind: "pagerduty_acknowledge", incidentId: id } as const;
const resolve = { kind: "pagerduty_resolve", incidentId: id } as const;
const note = {
	kind: "pagerduty_note",
	incidentId: id,
	text: "Waiting for the canary.\nCheck again in five minutes.",
} as const;

function ok(body: unknown, status = 200): WorkHttpResult {
	return { kind: "ok", status, body, headers: {} };
}
function setup(
	payload: WorkActionPayload,
	options: { practice?: boolean; user?: unknown; incident?: unknown; write?: WorkHttpResult } = {},
) {
	const profile = workProfileSettingsSchema.parse({
		id: "profile",
		name: "ACME work",
		createdAt: 1,
		updatedAt: 1,
		practiceMode: options.practice,
		connections: {
			pagerduty: {
				apiBaseUrl: "https://api.example.com",
				webUrl: "https://alerts.example.com",
				email: "alice@example.com",
			},
		},
	});
	const item = workItemSchema.parse({
		id: "item",
		profileId: profile.id,
		source: "pagerduty",
		sourceKey: `pagerduty:incident:${id}`,
		kind: "incident_assigned",
		title: "Investigate the alert",
		reason: "Assigned to you",
		url: null,
		state: "needs_you",
		stateSource: "rule",
		snoozedUntil: null,
		hiddenByRuleId: null,
		groupKeys: [],
		parentItemId: null,
		sourceVersion: "fixture",
		sourceUpdatedAt: 1,
		firstSeenAt: 1,
		updatedAt: 1,
		changeNote: null,
		sourceClosed: false,
		messages: [],
		body: null,
		taskLinks: [],
		unread: true,
		facet: {
			source: "pagerduty",
			entity: "incident",
			id,
			incidentNumber: 42,
			status: "triggered",
			urgency: "high",
			serviceId: "service",
			serviceName: "ACME API",
			assignees: ["Alice"],
			assignedToMe: true,
			escalationPolicy: null,
			createdAt: 1,
			shiftStart: null,
			shiftEnd: null,
			scheduleName: null,
		},
	});
	const signal = new AbortController().signal;
	const read = vi.fn<WorkActionContext["credentials"]["read"]>(async () => ({
		status: "found",
		secret: "synthetic-token",
	}));
	const request = vi.fn<WorkHttpClient["request"]>(async ({ method, url }) => {
		if (method !== "GET") return options.write ?? ok({});
		if (url.endsWith("/users/me")) return ok({ user: options.user ?? alice });
		return ok({ incident: options.incident ?? { id, status: "triggered", assignments: [{ assignee: alice }] } });
	});
	const context: WorkActionContext = { profile, item, credentials: { read }, http: { request }, signal };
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
		preview: executor.describe(payload, profile, item),
		practice: false,
		createdAt: 1,
		approvedAt: 2,
		completedAt: null,
		resultUrl: null,
		message: null,
	};
	return { action, context, request, read, execute: () => executor.execute(action, context) };
}

const headers = { Accept: "application/vnd.pagerduty+json;version=2", Authorization: "Token token=synthetic-token" };

describe("PagerDuty approved actions", () => {
	it.each([
		[acknowledge, "acknowledged", "Acknowledge as alice@example.com — stops escalation"],
		[resolve, "resolved", "Resolve as alice@example.com — closes"],
	] as const)("verifies identity and assignment before writing $kind", async (payload, status, preview) => {
		const { request, read, action, context, execute } = setup(payload);
		expect(action.preview).toContain(preview);
		expect(action.preview).toContain("incident #42 (ACME API)");
		await expect(execute()).resolves.toMatchObject({
			status: "succeeded",
			resultUrl: `https://alerts.example.com/incidents/${id}`,
		});
		expect(read).toHaveBeenCalledExactlyOnceWith("pagerduty", { signal: context.signal });
		expect(request.mock.calls.map(([entry]) => entry)).toEqual([
			{ method: "GET", url: "https://api.example.com/users/me", headers, signal: context.signal },
			{ method: "GET", url: `https://api.example.com/incidents/${id}`, headers, signal: context.signal },
			{
				method: "PUT",
				url: `https://api.example.com/incidents/${id}`,
				headers: { ...headers, From: "alice@example.com" },
				signal: context.signal,
				body: { incident: { type: "incident_reference", status } },
			},
		]);
	});

	it("writes the approved note verbatim after checking the actor and open status, even when assigned to someone else", async () => {
		const { action, request, execute } = setup(note, {
			incident: { id, status: "acknowledged", assignments: [{ assignee: bob }] },
		});
		expect(action.preview).toContain("incident #42 (ACME API)");
		expect(action.preview.endsWith(note.text)).toBe(true);
		await expect(execute()).resolves.toMatchObject({ status: "succeeded" });
		expect(request.mock.calls.map(([entry]) => entry)).toMatchObject([
			{ method: "GET", url: "https://api.example.com/users/me" },
			{ method: "GET", url: `https://api.example.com/incidents/${id}` },
			{
				method: "POST",
				url: `https://api.example.com/incidents/${id}/notes`,
				headers: { From: "alice@example.com" },
				body: { note: { content: note.text } },
			},
		]);
	});

	it.each([acknowledge, resolve, note])(
		"blocks $kind when the saved token belongs to a different actor",
		async (payload) => {
			const { execute, request } = setup(payload, { user: bob });
			await expect(execute()).resolves.toMatchObject({
				status: "blocked",
				message: expect.stringContaining("approved account"),
			});
			expect(request).toHaveBeenCalledTimes(1);
		},
	);

	it.each([
		[{ id, status: "resolved", assignments: [{ assignee: alice }] }, "already resolved"],
		[{ id, status: "triggered", assignments: [{ assignee: bob }] }, "no longer assigned"],
		[{ id: "another-incident", status: "triggered", assignments: [{ assignee: alice }] }, "did not confirm"],
	] as const)("blocks an acknowledge/resolve that no longer meets its preconditions", async (incident, reason) => {
		for (const payload of [acknowledge, resolve]) {
			const { request, execute } = setup(payload, { incident });
			await expect(execute()).resolves.toMatchObject({
				status: "blocked",
				message: expect.stringContaining(reason),
			});
			expect(request.mock.calls.every(([entry]) => entry.method === "GET")).toBe(true);
		}
	});

	it("blocks a second acknowledgement without affecting the ability to resolve", async () => {
		const incident = { id, status: "acknowledged", assignments: [{ assignee: alice }] };
		const ack = setup(acknowledge, { incident });
		await expect(ack.execute()).resolves.toMatchObject({
			status: "blocked",
			message: expect.stringContaining("reset its timeout"),
		});
		expect(ack.request.mock.calls.map(([entry]) => entry.method)).toEqual(["GET", "GET"]);
		await expect(setup(resolve, { incident }).execute()).resolves.toMatchObject({ status: "succeeded" });
	});

	it("blocks a note on a resolved incident without sending it", async () => {
		const { execute, request } = setup(note, { incident: { id, status: "resolved", assignments: [] } });
		await expect(execute()).resolves.toMatchObject({
			status: "blocked",
			message: expect.stringContaining("already resolved"),
		});
		expect(request.mock.calls.map(([entry]) => entry.method)).toEqual(["GET", "GET"]);
	});

	it("rejects invalid, mismatched or retired destinations, practice mode, and empty notes before credentials or network", async () => {
		const retired = setup(note);
		retired.context.item.sourceKey = "retired:item";
		const variants = [
			retired,
			setup({ ...note, incidentId: "../other" }),
			setup({ ...note, incidentId: "other" }),
			setup(note, { practice: true }),
			setup({ ...note, text: " \n " }),
		];
		for (const { request, read, execute } of variants) {
			const result = await execute();
			expect(["failed", "blocked"]).toContain(result.status);
			expect(request).not.toHaveBeenCalled();
			expect(read).not.toHaveBeenCalled();
		}
	});

	it.each([
		[{ kind: "timeout" }, "unknown_outcome"],
		[{ kind: "timeout", notSent: true }, "failed"],
		[{ kind: "http_error", status: 503, body: {}, headers: {} }, "unknown_outcome"],
		[{ kind: "http_error", status: 422, body: {}, headers: {} }, "failed"],
	] as const)("classifies unsuccessful mutations without retrying", async (write, status) => {
		const { request, execute } = setup(resolve, { write });
		await expect(execute()).resolves.toMatchObject({ status });
		expect(request.mock.calls.filter(([entry]) => entry.method === "PUT")).toHaveLength(1);
	});
});
