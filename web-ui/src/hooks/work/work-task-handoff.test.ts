import { applyProjectBoardCommands } from "@runtime-board-commands";
import type { RuntimeProjectBoardCommandBatchEnvelope, WorkTaskDraft } from "@runtime-contract";
import { describe, expect, it, vi } from "vitest";
import { ProjectStateConflictError } from "@/runtime/project-state-query";
import { createTestProjectStateResponse } from "@/test-utils/task-session-factory";
import { stagePreparedWorkTask } from "./use-work-task-handoff";
import { getWorkTaskAttempt, startWorkTaskAttempt } from "./work-task-attempts";
import { commitWorkTaskHandoff, prepareWorkTaskHandoff, type WorkTaskTarget } from "./work-task-handoff";

const draft: WorkTaskDraft & { projectId: string } = {
	itemId: "acme-1",
	projectId: "project-a",
	templateId: null,
	title: "Investigate ACME-1",
	prompt: "Review the steps in ACME-1.",
	baseRef: "origin/acme-1",
	branch: "acme-1-fix",
	useWorktree: true,
	agent: { agentId: "pi", piOptions: { thinkingLevel: "high" } },
	openEditor: true,
	containsUntrustedContent: false,
	pullRequestLink: null,
	projectNote: null,
	jiraLink: {
		linkId: "draft-only",
		linkedAt: 123,
		url: "https://jira.example.com/browse/ACME-1",
		host: "jira.example.com",
		key: "ACME-1",
	},
};

function setup({ dropFirstResponse = false, forgetReceipt = false } = {}) {
	const before = createTestProjectStateResponse({ revision: 11, sessions: {} });
	let state = before;
	let receipt: string | null = null;
	const read = vi.fn(async () => state);
	const write = vi.fn(async (_projectId: string, input: RuntimeProjectBoardCommandBatchEnvelope) => {
		if (receipt === input.commandId) return { state, changed: false, acceptedChange: true, replayed: true };
		if (state.revision !== input.expectedRevision) throw new ProjectStateConflictError(state.revision);
		const { board, changed } = applyProjectBoardCommands(state.board, input.commands);
		state = { ...state, revision: state.revision + 1, board };
		if (!forgetReceipt) receipt = input.commandId;
		if (dropFirstResponse) throw new Error("Response lost after commit");
		return { state, changed, acceptedChange: changed, replayed: false };
	});
	const apply = vi.fn();
	const deps = {
		save: (prepared: ReturnType<typeof prepareWorkTaskHandoff>) =>
			stagePreparedWorkTask(prepared, { read, write, apply }),
		link: vi.fn(async (_target: WorkTaskTarget & { itemId: string }) => ({})),
		start: vi.fn(async (_target: WorkTaskTarget, _revision: number) => undefined),
	};
	return {
		before,
		deps,
		read,
		write,
		apply,
		deleteCommitted: () => {
			state = { ...state, board: before.board, revision: state.revision + 1 };
		},
	};
}

function prepare(before: ReturnType<typeof createTestProjectStateResponse>) {
	return prepareWorkTaskHandoff({ draft, agentId: "pi", defaultBranchRef: "main" }, before);
}

describe("Work task handoff", () => {
	it("applies one acknowledged batch with the Review task and Jira link before linking Work and starting", async () => {
		const { before, deps, write, apply } = setup();
		const result = await commitWorkTaskHandoff(prepare(before), deps);
		const target = result.task;
		expect(target).not.toBeNull();
		expect(result.warning).toBeUndefined();
		expect(write).toHaveBeenCalledWith("project-a", {
			commandId: expect.any(String),
			expectedRevision: 11,
			commands: [
				expect.objectContaining({
					kind: "create_task",
					taskId: target?.taskId,
					columnId: "review",
					title: draft.title,
					branch: "acme-1-fix",
					baseRef: "origin/acme-1",
					piOptions: { thinkingLevel: "high" },
				}),
				expect.objectContaining({
					kind: "set_task_links",
					taskId: target?.taskId,
					expectedTaskCreatedAt: target?.taskCreatedAt,
					jiraLink: {
						expectedLinkId: null,
						value: expect.objectContaining({ key: "ACME-1", linkId: expect.not.stringMatching(/^draft-only$/) }),
					},
				}),
			],
		});
		expect(deps.link).toHaveBeenCalledWith({ ...target, itemId: "acme-1" });
		expect(deps.start).toHaveBeenCalledWith(target, 12);
		expect(write).toHaveBeenCalledBefore(apply);
		expect(apply).toHaveBeenCalledBefore(deps.link);
		expect(deps.link).toHaveBeenCalledBefore(deps.start);
	});

	it.each([false, true])(
		"replays the exact batch when the committed response is lost (receipt pruned=%s)",
		async (forgetReceipt) => {
			const { before, deps, write, read, apply } = setup({ dropFirstResponse: true, forgetReceipt });
			const prepared = prepare(before);
			await expect(startWorkTaskAttempt(prepared, false, deps)).rejects.toThrow("Response lost after commit");
			expect(getWorkTaskAttempt(draft.itemId)?.pending).toBe(prepared);
			expect(deps.link).not.toHaveBeenCalled();
			expect(deps.start).not.toHaveBeenCalled();
			// A reopened editor may build a new draft, but must complete the pending save instead.
			const result = await startWorkTaskAttempt(prepare(before), false, deps);
			expect(getWorkTaskAttempt(draft.itemId)).toBeUndefined();
			expect(write).toHaveBeenCalledTimes(2);
			expect(write.mock.calls[1]?.[1]).toBe(write.mock.calls[0]?.[1]);
			expect(read).toHaveBeenCalledTimes(forgetReceipt ? 1 : 0);
			expect(result.task).not.toBeNull();
			expect(
				(await read()).board.columns.flatMap(({ cards }) => cards).filter(({ id }) => id === result.task?.taskId),
			).toHaveLength(1);
			expect((await read()).revision).toBe(12);
			expect(apply).toHaveBeenCalledOnce();
			expect(deps.link).toHaveBeenCalledOnce();
			expect(deps.start).toHaveBeenCalledOnce();
		},
	);

	it("does not recreate a missing task after an ambiguous save when the receipt is gone", async () => {
		const { before, deps, write, deleteCommitted } = setup({ dropFirstResponse: true, forgetReceipt: true });
		const prepared = prepare(before);
		await expect(commitWorkTaskHandoff(prepared, deps)).rejects.toThrow("Response lost after commit");
		deleteCommitted();
		await expect(commitWorkTaskHandoff(prepared, deps)).rejects.toThrow("the task could not be verified");
		expect(write).toHaveBeenCalledTimes(2);
		expect(deps.link).not.toHaveBeenCalled();
		expect(deps.start).not.toHaveBeenCalled();
	});

	it("rejects an unreviewed start before submitting any command", () => {
		const { before, write, deps } = setup();
		expect(() =>
			prepareWorkTaskHandoff(
				{ draft: { ...draft, containsUntrustedContent: true }, agentId: "pi", defaultBranchRef: "main" },
				before,
			),
		).toThrow("Review the task prompt");
		expect(write).not.toHaveBeenCalled();
		expect(deps.start).not.toHaveBeenCalled();
	});

	it("preserves the linked task and warns when the launch cannot be confirmed", async () => {
		const { before, deps } = setup();
		deps.start.mockRejectedValueOnce(new Error("Start response unavailable"));
		const result = await commitWorkTaskHandoff(prepare(before), deps);
		expect(result.task).not.toBeNull();
		expect(deps.link).toHaveBeenCalledWith({ ...result.task, itemId: draft.itemId });
		expect(result.warning).toMatch(/could not confirm that its agent started/);
	});

	it("preserves an accepted task but does not launch when its Work link fails", async () => {
		const { before, deps } = setup();
		deps.link.mockRejectedValueOnce(new Error("Link unavailable"));
		const result = await commitWorkTaskHandoff(prepare(before), deps);
		expect(result.task).not.toBeNull();
		expect(result.warning).toMatch(/created but could not be linked/);
		expect(deps.start).not.toHaveBeenCalled();
	});
});
