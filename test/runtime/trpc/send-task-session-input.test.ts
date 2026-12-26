import { describe, expect, it, vi } from "vitest";

import { TaskResourceOperationCoordinator } from "../../../src/core";
import type { TerminalSessionManager } from "../../../src/terminal";
import { handleSendTaskSessionInput } from "../../../src/trpc/handlers/send-task-session-input";
import {
	createTestTaskNativeWorkEvidence,
	createTestTaskOutstandingInteraction,
	createTestTaskSessionSummary,
} from "../../utilities/task-session-factory";

const scope = { projectId: "project-1", projectPath: "/repo" };
const terminalSubmitTerminator = process.platform === "win32" ? "\r" : "\n";
const taskResourceOperations = new TaskResourceOperationCoordinator();

describe("handleSendTaskSessionInput", () => {
	it("preserves transport bytes while forwarding explicit submit intent", async () => {
		const summary = createTestTaskSessionSummary({ taskId: "task-1", state: "running" });
		const writeInput = vi.fn(() => summary);
		const terminalManager = { writeInput } as unknown as TerminalSessionManager;

		const response = await handleSendTaskSessionInput(
			scope,
			{ taskId: "task-1", text: "continue\r\n", appendNewline: false, intent: "submit" },
			{ getScopedTerminalManager: vi.fn(async () => terminalManager), taskResourceOperations },
		);

		expect(response).toEqual({ ok: true, summary });
		expect(writeInput).toHaveBeenCalledWith("task-1", Buffer.from("continue\r\n"), {
			explicitUserSubmission: true,
		});
	});

	it("uses the platform terminal Enter sequence while submitting", async () => {
		const writeInput = vi.fn(() => createTestTaskSessionSummary({ taskId: "task-1" }));
		const terminalManager = { writeInput } as unknown as TerminalSessionManager;

		await handleSendTaskSessionInput(
			scope,
			{ taskId: "task-1", text: "continue", appendNewline: true, intent: "submit" },
			{ getScopedTerminalManager: vi.fn(async () => terminalManager), taskResourceOperations },
		);

		expect(writeInput).toHaveBeenCalledWith("task-1", Buffer.from(`continue${terminalSubmitTerminator}`), {
			explicitUserSubmission: true,
		});
	});

	it("lets structured callers separate newline transport from submit intent", async () => {
		const writeInput = vi.fn(() => createTestTaskSessionSummary({ taskId: "task-1" }));
		const terminalManager = { writeInput } as unknown as TerminalSessionManager;

		await handleSendTaskSessionInput(
			scope,
			{ taskId: "task-1", text: "continue", appendNewline: true, intent: "write" },
			{ getScopedTerminalManager: vi.fn(async () => terminalManager), taskResourceOperations },
		);

		expect(writeInput).toHaveBeenCalledWith("task-1", Buffer.from(`continue${terminalSubmitTerminator}`), {
			explicitUserSubmission: false,
		});
	});
});

describe("mobile admission at the final native write", () => {
	it("does not write when a grant is revoked during an asynchronous ownership check", async () => {
		const writeInput = vi.fn(() => createTestTaskSessionSummary({ taskId: "task-1" }));
		const terminalManager = { writeInput } as unknown as TerminalSessionManager;
		let release: (() => void) | undefined;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered: (() => void) | undefined;
		const reached = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let active = true;
		const request = handleSendTaskSessionInput(
			scope,
			{ taskId: "task-1", text: "do not send", appendNewline: true, intent: "submit" },
			{
				getScopedTerminalManager: async () => terminalManager,
				taskResourceOperations,
				assertNativeInputAllowed: async () => {
					entered?.();
					await blocked;
				},
				beforeWrite: () => {
					if (!active) throw new Error("not_paired");
				},
			},
		);
		await reached;
		active = false;
		release?.();
		expect(await request).toMatchObject({ ok: false });
		expect(writeInput).not.toHaveBeenCalled();
	});
});

describe("mobile working replies at the final native write", () => {
	const working = createTestTaskSessionSummary({
		taskId: "task-1",
		state: "running",
		agentId: "codex",
		pid: 42,
		sessionInstanceId: "launch-1",
		nativeWorkEvidence: createTestTaskNativeWorkEvidence({ provider: "codex", sessionInstanceId: "launch-1" }),
	});
	async function send(summary = working, identity = "launch-1", allowMobileWorkingReply = true) {
		const writeInput = vi.fn(() => summary);
		const manager = {
			store: { getSummary: () => summary },
			getTaskSessionProcessIdentity: () => ({ sessionInstanceId: identity }),
			writeInput,
		} as unknown as TerminalSessionManager;
		const response = await handleSendTaskSessionInput(
			scope,
			{ taskId: "task-1", text: "keep going", intent: "submit", replyToSessionInstanceId: "launch-1" },
			{ getScopedTerminalManager: async () => manager, taskResourceOperations, allowMobileWorkingReply },
		);
		return { response, writeInput };
	}
	it("submits to a proven working launch only when the companion explicitly opts in", async () => {
		const { response, writeInput } = await send();
		expect(response.ok).toBe(true);
		expect(writeInput).toHaveBeenCalledExactlyOnceWith("task-1", Buffer.from("\x1b[200~keep going\x1b[201~\r"), {
			explicitUserSubmission: true,
		});
		const desktop = await send(working, "launch-1", false);
		expect(desktop.response.ok).toBe(false);
		expect(desktop.writeInput).not.toHaveBeenCalled();
	});
	it.each([
		{
			label: "optimistic initial Running",
			summary: {
				...working,
				nativeWorkEvidence: null,
				initialWorkConfirmation: { sessionInstanceId: "launch-1", deadlineAt: Date.now() + 45_000 },
			},
		},
		{ label: "unconfirmed Running", summary: { ...working, nativeWorkEvidence: null } },
		{
			label: "mismatched work evidence",
			summary: {
				...working,
				nativeWorkEvidence: createTestTaskNativeWorkEvidence({
					provider: "codex",
					sessionInstanceId: "previous-launch",
				}),
			},
		},
		{
			label: "waiting approval",
			summary: { ...working, outstandingInteraction: createTestTaskOutstandingInteraction({ kind: "permission" }) },
		},
		{
			label: "answered approval",
			summary: {
				...working,
				outstandingInteraction: createTestTaskOutstandingInteraction({
					kind: "permission",
					status: "response_submitted",
				}),
			},
		},
		{
			label: "unknown approval",
			summary: {
				...working,
				outstandingInteraction: createTestTaskOutstandingInteraction({
					kind: "permission",
					status: "resolution_unknown",
				}),
			},
		},
		{
			label: "waiting subagent",
			summary: { ...working, subagentInteractions: [createTestTaskOutstandingInteraction({ kind: "permission" })] },
		},
		{
			label: "interrupted",
			summary: { ...working, state: "awaiting_review" as const, reviewReason: "interrupted" as const },
		},
		{ label: "stopped", summary: { ...working, pid: null } },
	])("rejects $label even with the mobile opt-in", async ({ summary }) => {
		const { response, writeInput } = await send(summary);
		expect(response.ok).toBe(false);
		expect(writeInput).not.toHaveBeenCalled();
	});
	it("rejects a replacement PTY despite a still-working summary", async () => {
		const { response, writeInput } = await send(working, "replacement");
		expect(response.ok).toBe(false);
		expect(writeInput).not.toHaveBeenCalled();
	});
});

describe("board quick replies", () => {
	const ready = createTestTaskSessionSummary({
		taskId: "task-1",
		state: "awaiting_review",
		reviewReason: "hook",
		agentId: "codex",
		pid: 42,
		sessionInstanceId: "launch-1",
	});
	async function send(summary = ready, identity = "launch-1", text = "Check the layout\non a narrow screen") {
		const writeInput = vi.fn(() => summary);
		const manager = {
			store: { getSummary: () => summary },
			getTaskSessionProcessIdentity: () => ({ sessionInstanceId: identity }),
			writeInput,
		} as unknown as TerminalSessionManager;
		const response = await handleSendTaskSessionInput(
			scope,
			{ taskId: "task-1", text, intent: "submit", replyToSessionInstanceId: "launch-1" },
			{ getScopedTerminalManager: async () => manager, taskResourceOperations },
		);
		return { response, writeInput };
	}
	it("submits multiline text as one bracketed paste to the exact ready launch", async () => {
		const { response, writeInput } = await send();
		expect(response.ok).toBe(true);
		expect(writeInput).toHaveBeenCalledWith(
			"task-1",
			Buffer.from("\x1b[200~Check the layout\non a narrow screen\x1b[201~\r"),
			{ explicitUserSubmission: true },
		);
	});
	it.each([
		{ ...ready, pid: null },
		{ ...ready, sessionInstanceId: "replacement" },
		{ ...ready, state: "running" as const },
		{ ...ready, outstandingInteraction: createTestTaskOutstandingInteraction() },
		{ ...ready, outstandingInteraction: createTestTaskOutstandingInteraction({ status: "response_submitted" }) },
		{ ...ready, reviewReason: "unconfirmed" as const },
		{ ...ready, agentId: null },
	])("rejects stale, busy, stopped, uncertain, and approval prompts before writing", async (summary) => {
		const { response, writeInput } = await send(summary);
		expect(response.ok).toBe(false);
		expect(writeInput).not.toHaveBeenCalled();
	});
	it("rechecks the actual PTY identity, not just its projected summary", async () => {
		const { response, writeInput } = await send(ready, "replacement");
		expect(response.ok).toBe(false);
		expect(writeInput).not.toHaveBeenCalled();
	});
	it.each([
		"\x1b[201~unsafe",
		"line\r\n\x1b[201~unsafe",
		"\u0003",
		"standalone\rreturn",
		"extra\r\r\nreturn",
		" ",
		"x".repeat(8_001),
		`${"x".repeat(7_999)}\r\n`,
	])("rejects terminal control bytes and invalid lengths", async (text) => {
		const { response, writeInput } = await send(ready, "launch-1", text);
		expect(response.ok).toBe(false);
		expect(writeInput).not.toHaveBeenCalled();
	});
});
