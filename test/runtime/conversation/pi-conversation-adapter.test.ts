import { appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type ConversationBoundaryEntry,
	type ConversationEntry,
	type ConversationMessageEntry,
	type ConversationReadLimits,
	createConversationProgressCursor,
	createConversationReadService,
	DEFAULT_CONVERSATION_READ_LIMITS,
} from "../../../src/conversation/index.js";
import { exportPiConversation } from "../../../src/conversation/pi-conversation-export.js";
import { createTempDir } from "../../utilities/temp-dir.js";

const SESSION = "pi-synthetic-session";
const INSTANCE = "pi-synthetic-launch";
const HEADER = (cwd: string, id = SESSION) =>
	JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: "2026-08-24T12:00:00Z" });
function record(id: string, parentId: string | null, type: string, extra: Record<string, unknown> = {}) {
	return JSON.stringify({ type, id, parentId, timestamp: "2026-08-24T12:00:00Z", ...extra });
}
function message(id: string, parentId: string | null, role: "user" | "assistant", content: unknown) {
	return record(id, parentId, "message", { message: { role, content, timestamp: 1, stopReason: "stop" } });
}
function text(value: string) {
	return [{ type: "text", text: value }];
}

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

async function harness(input?: {
	id?: string;
	instance?: string;
	cwd?: string;
	history?: string[];
	limits?: ConversationReadLimits;
}) {
	const temporary = createTempDir("pi-conversation-");
	cleanups.push(temporary.cleanup);
	const cwd = join(temporary.path, "checkout");
	const sessionDir = join(temporary.path, "native-storage");
	await Promise.all([mkdir(cwd), mkdir(sessionDir)]);
	const path = join(sessionDir, "provider-selected.jsonl");
	await writeFile(path, `${[HEADER(input?.cwd ?? cwd), ...(input?.history ?? [])].join("\n")}\n`);
	const service = createConversationReadService({
		sessions: {
			resolveTaskSession: async (projectId, taskId) => ({
				projectId,
				taskId,
				agentId: "pi",
				providerSessionId: input?.id ?? SESSION,
				sessionInstanceId: input?.instance ?? INSTANCE,
				sessionLaunchPath: cwd,
			}),
		},
		hints: {
			getHint: () => ({
				providerId: "pi",
				providerSessionId: SESSION,
				sessionInstanceId: INSTANCE,
				sourcePath: path,
			}),
		},
		limits: input?.limits,
	});
	return {
		path,
		cwd,
		read: (maxMessages?: number) =>
			service.readRecent({ projectId: "project-1", taskId: "task-1", ...(maxMessages ? { maxMessages } : {}) }),
	};
}

function messages(result: Awaited<ReturnType<Awaited<ReturnType<typeof harness>>["read"]>>) {
	const entries: readonly ConversationEntry[] = result.entries;
	return entries
		.filter((entry): entry is ConversationMessageEntry => entry.type === "message")
		.map((entry) => ({ role: entry.role, text: entry.text, id: entry.id }));
}

describe("bounded Pi conversation via ConversationReadService", () => {
	it("reads only the saved leaf's lineage, preserving public text and compaction/branch boundaries", async () => {
		const h = await harness({
			history: [
				message("u1", null, "user", text("first prompt")),
				message("a1", "u1", "assistant", [
					{ type: "thinking", thinking: "hidden sentinel" },
					{ type: "toolCall", id: "tool", name: "read", arguments: { secret: "tool sentinel" } },
					{ type: "text", text: "**answer**" },
				]),
				message("off-branch", "u1", "assistant", text("other branch sentinel")),
				record("comp", "a1", "compaction", { summary: "private summary sentinel", firstKeptEntryId: "a1" }),
				record("branch", "comp", "branch_summary", { summary: "private branch sentinel", fromId: "a1" }),
				message("u2", "branch", "user", "another prompt"),
				record("result", "u2", "message", {
					message: { role: "toolResult", content: [{ type: "text", text: "tool result sentinel" }] },
				}),
				message("a2", "result", "assistant", text("final reply")),
			],
		});
		const first = await h.read();
		const second = await h.read();
		expect(first.status).toBe("available");
		expect(messages(first).map(({ role, text }) => ({ role, text }))).toEqual([
			{ role: "user", text: "first prompt" },
			{ role: "assistant", text: "**answer**" },
			{ role: "user", text: "another prompt" },
			{ role: "assistant", text: "final reply" },
		]);
		const entries: readonly ConversationEntry[] = first.entries;
		expect(
			entries
				.filter((entry): entry is ConversationBoundaryEntry => entry.type === "boundary")
				.map((entry) => entry.kind),
		).toEqual(["compacted", "history_gap"]);
		expect(JSON.stringify(first)).not.toMatch(/sentinel/);
		expect(messages(second)).toEqual(messages(first));
		const limited = await h.read(2);
		expect(limited.status).toBe("available");
		expect(messages(limited).map((entry) => entry.text)).toEqual(["another prompt", "final reply"]);
		expect(limited.hasOlder).toBe(true);
		expect(limited.entries[0]).toMatchObject({ type: "boundary", kind: "history_gap" });
	});

	it.each([
		["stop", "public"],
		["length", "public"],
		["toolUse", "public"],
		["deferred", "withheld"],
		["pending", "withheld"],
		["error", "withheld"],
		["aborted", "withheld"],
		["unknown", "malformed"],
		["stop", "malformed"],
		["deferred", "malformed"],
		["pending", "malformed"],
		["error", "malformed"],
		["aborted", "malformed"],
	])("classifies %s as %s across history, export and progress", async (stopReason, classification) => {
		const content = [
			{ type: "thinking", redacted: true, thinkingSignature: "private" },
			{ type: "text", text: "First" },
			{ type: "toolCall", id: "t", name: "read", arguments: { text: "private" } },
			{ type: "text", text: "  " },
			{ type: "text", text: "Second" },
		];
		if (classification === "malformed" && stopReason !== "unknown")
			content.push({ type: "unknown", text: "private" });
		const h = await harness({
			history: [
				message("prior", null, "assistant", text("Prior")),
				record("reply", "prior", "message", { message: { role: "assistant", timestamp: 1, stopReason, content } }),
			],
		});
		const hint = {
			providerId: "pi" as const,
			providerSessionId: SESSION,
			sessionInstanceId: INSTANCE,
			sourcePath: h.path,
		};
		const source = { hint, sessionInstanceId: INSTANCE, launchPath: h.cwd };
		const history = await h.read();
		const cursor = createConversationProgressCursor({ ...source, since: 0, limits: { deadlineMs: 5_000 } });
		const reply = classification === "public" ? "First\n\nSecond" : null;
		expect((await cursor.read()).text).toBe(reply);
		const copy = exportPiConversation({ ...source, sessionId: SESSION });
		if (classification === "malformed") {
			await expect(copy).rejects.toThrow("unreadable");
			expect(history.status).toBe("degraded");
			expect(messages(history)).toEqual([]);
		} else {
			await expect(copy).resolves.toBe(`## Pi\n\nPrior${reply ? `\n\n## Pi\n\n${reply}` : ""}\n`);
			expect(history.status).toBe("available");
			expect(messages(history).map((entry) => entry.text)).toEqual(reply ? ["Prior", reply] : ["Prior"]);
		}
	});

	it("observes a complete late append on the next bounded read", async () => {
		const h = await harness({ history: [message("u", null, "user", "Initial prompt")] });
		expect(messages(await h.read()).map((entry) => entry.text)).toEqual(["Initial prompt"]);
		await appendFile(h.path, `${message("a", "u", "assistant", text("Late saved reply"))}\n`);
		expect(messages(await h.read()).map((entry) => entry.text)).toEqual(["Initial prompt", "Late saved reply"]);
	});

	it("requires matching current launch hint, exact session header and launch checkout", async () => {
		const h = await harness({ history: [message("u", null, "user", "allowed")] });
		const wrongInstance = await harness({ instance: "previous-launch", history: [message("u", null, "user", "no")] });
		const wrongSession = await harness({ id: "other-session", history: [message("u", null, "user", "no")] });
		const wrongCwd = await harness({ cwd: h.cwd, history: [message("u", null, "user", "no")] });
		expect((await h.read()).status).toBe("available");
		expect(await wrongInstance.read()).toMatchObject({ status: "source_missing", entries: [] });
		expect(await wrongSession.read()).toMatchObject({ status: "source_missing", entries: [] });
		expect(await wrongCwd.read()).toMatchObject({ status: "session_mismatch", entries: [] });
		await writeFile(h.path, `${HEADER(h.cwd, "other-session")}\n${message("u", null, "user", "no")}\n`);
		expect(await h.read()).toMatchObject({ status: "session_mismatch", entries: [] });
	});

	it("does not select a displaced branch from malformed or incomplete tails", async () => {
		const h = await harness({
			history: [message("a", null, "assistant", text("good")), message("b", null, "assistant", text("latest"))],
		});
		await appendFile(h.path, "{not a complete jsonl record");
		const broken = await h.read();
		expect(broken.status).toBe("degraded");
		expect(messages(broken)).toEqual([]);
		expect(broken.diagnostics.issues).toContain("incomplete_tail");
		await writeFile(h.path, `${HEADER(h.cwd)}\n${message("leaf", "missing", "user", "isolated")}\n`);
		const orphan = await h.read();
		expect(orphan.status).toBe("degraded");
		expect(orphan.diagnostics.issues).toContain("history_reconstruction_incomplete");
		expect(messages(orphan).map((entry) => entry.text)).toEqual(["isolated"]);
	});

	it("bounds huge records, scanned history and public text without exposing skipped data", async () => {
		const limits = {
			...DEFAULT_CONVERSATION_READ_LIMITS,
			maxSourceBytes: 4_096,
			maxRawRecordBytes: 512,
			maxMessageBytes: 80,
			maxRecords: 5,
			tailChunkBytes: 128,
		};
		const h = await harness({
			limits,
			history: [
				message("huge", null, "assistant", text("private ".repeat(100))),
				message("short", "huge", "user", "**Markdown** é\u001b[31m"),
				message("last", "short", "assistant", text("z".repeat(200))),
			],
		});
		const r = await h.read();
		expect(r.status).toBe("degraded");
		expect(r.diagnostics.sourceBytesExamined).toBeLessThanOrEqual(limits.maxSourceBytes);
		expect(r.diagnostics.recordsExamined).toBeLessThanOrEqual(limits.maxRecords);
		expect(JSON.stringify(r)).not.toContain("private ");
		expect(r.diagnostics.issues).toContain("message_truncated");
	});

	it("does not project unknown roles, blocks, or provider error messages", async () => {
		const h = await harness({
			history: [
				message("u", null, "user", "public"),
				record("extension", "u", "custom_message", { content: "extension secret sentinel", display: true }),
				record("system", "extension", "message", {
					message: { role: "system", content: "system secret sentinel" },
				}),
				record("bad", "system", "message", {
					message: {
						role: "assistant",
						content: text("error secret sentinel"),
						timestamp: 1,
						stopReason: "error",
					},
				}),
			],
		});
		const result = await h.read();
		expect(messages(result).map((entry) => entry.text)).toEqual(["public"]);
		expect(JSON.stringify(result)).not.toContain("secret sentinel");
		await appendFile(h.path, `${record("unknown", "bad", "unknown_extension", { secret: "private" })}\n`);
		const opaque = await h.read();
		expect(opaque.status).toBe("degraded");
		expect(messages(opaque)).toEqual([]);
	});

	it("rejects missing exact source and never searches for a similarly named session", async () => {
		const h = await harness({ history: [message("u", null, "user", "safe")] });
		await rename(h.path, `${h.path}.moved`);
		expect(await h.read()).toMatchObject({ status: "source_missing", entries: [] });
	});
});
