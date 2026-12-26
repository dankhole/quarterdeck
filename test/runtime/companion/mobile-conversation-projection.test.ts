import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	conversationGeneration,
	projectMobileConversation,
} from "../../../src/companion/mobile-conversation-projection";
import { MOBILE_MAX_CONVERSATION_BYTES, parseMobileResponse } from "../../../src/companion/mobile-protocol";
import { openRelay, sealRelay } from "../../../src/companion/relay-crypto";
import type { ConversationReadResult } from "../../../src/conversation/contracts";

const base = {
	projectId: "project",
	projectToken: "token",
	taskId: "task",
	taskCreatedAt: 5,
	generation: "opaque",
	liveness: "historical" as const,
	prompt: "Saved prompt",
	savedReply: "Saved reply",
};
const diagnostics = {
	sourceBytesExamined: 0,
	recordsExamined: 0,
	lookupEntriesExamined: 0,
	returnedMessages: 0,
	returnedBoundaries: 0,
	durationMs: 0,
	issues: [],
} as const;

describe("mobile conversation projection", () => {
	it("does not splice fallback into validated chronological messages or expose provider metadata", () => {
		const read: ConversationReadResult = {
			status: "available",
			reason: null,
			hasOlder: false,
			incomplete: false,
			requestedMessages: 24,
			diagnostics,
			entries: [
				{ type: "message", id: "native-1", role: "user", text: "Same text" },
				{ type: "message", id: "native-2", role: "user", text: "Same text" },
				{ type: "message", id: "native-3", role: "assistant", text: "Answer" },
			],
		};
		const first = projectMobileConversation({ ...base, read });
		const second = projectMobileConversation({ ...base, read });
		expect(first).toEqual(second);
		expect(first.entries).toMatchObject([
			{ role: "user", text: "Same text" },
			{ role: "user", text: "Same text" },
			{ role: "assistant", text: "Answer" },
		]);
		expect(first.entries[0]?.id).not.toBe(first.entries[1]?.id);
		expect(first.fallback).toEqual([]);
		expect(JSON.stringify(first)).not.toContain("native-1");
		expect(parseMobileResponse(first)).toEqual(first);
	});

	it("shows a labeled fallback rather than a boundary-only phantom conversation", () => {
		const read: ConversationReadResult = {
			status: "degraded",
			reason: "history_reconstruction_incomplete",
			hasOlder: true,
			incomplete: true,
			requestedMessages: 24,
			diagnostics,
			entries: [{ type: "boundary", kind: "history_gap", id: "gap" }],
		};
		expect(projectMobileConversation({ ...base, read })).toMatchObject({
			entries: [],
			availability: "degraded",
			partial: true,
			fallback: [
				{ label: "task_prompt", text: "Saved prompt" },
				{ label: "saved_reply", text: "Saved reply" },
			],
		});
	});

	it("budgets complete serialized JSON and encrypted relay frames, retaining a marked recent tail", async () => {
		const read: ConversationReadResult = {
			status: "available",
			reason: null,
			hasOlder: false,
			incomplete: false,
			requestedMessages: 24,
			diagnostics,
			entries: Array.from({ length: 24 }, (_, index) => ({
				type: "message" as const,
				id: `native-${index}`,
				role: "assistant" as const,
				// JSON escaping costs more than raw UTF-8; all content is synthetic.
				text: `${index}:${'\n\\"🌱'.repeat(7_000)}`,
			})),
		};
		const response = projectMobileConversation({ ...base, read });
		expect(response.partial).toBe(true);
		expect(response.entries[0]).toMatchObject({ role: "boundary", boundaryKind: "history_gap" });
		expect(response.entries.at(-1)).toMatchObject({ role: "assistant", text: expect.stringContaining("23:") });
		expect(Buffer.byteLength(JSON.stringify(response), "utf8")).toBeLessThanOrEqual(MOBILE_MAX_CONVERSATION_BYTES);
		expect(parseMobileResponse(response)).toEqual(response);
		const room = randomBytes(16).toString("hex");
		const key = randomBytes(32).toString("base64url");
		const body = { id: randomUUID(), status: 200, body: response };
		const wire = await sealRelay(key, room, "response", body);
		expect(wire.byteLength).toBeLessThan(256 * 1024);
		expect(await openRelay(key, room, "response", wire)).toEqual(body);
	});

	it("binds opaque generations to the provider and exact launch without leaking their values", () => {
		const identity = {
			grantId: "grant",
			projectId: "project",
			projectPath: "/private/location",
			taskId: "task",
			taskCreatedAt: 5,
			agentId: "pi",
			providerSessionId: "provider-secret",
			sessionInstanceId: "launch",
			pid: 42,
		};
		const generation = conversationGeneration(identity);
		expect(generation).toBe(conversationGeneration(identity));
		expect(generation).not.toContain("provider-secret");
		for (const changed of [
			{ projectPath: "/private/other" },
			{ taskCreatedAt: 6 },
			{ agentId: "codex" },
			{ providerSessionId: "other" },
			{ sessionInstanceId: "replacement" },
			{ pid: null },
		])
			expect(conversationGeneration({ ...identity, ...changed })).not.toBe(generation);
	});
});
