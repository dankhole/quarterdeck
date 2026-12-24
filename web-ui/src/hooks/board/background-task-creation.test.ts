// @vitest-environment node

import { applyProjectBoardCommands as reduceBoardCommands } from "@runtime-board-commands";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as projectStateQuery from "@/runtime/project-state-query";
import type { RuntimeTaskLifecycleCommand, RuntimeTaskLifecycleResult } from "@/runtime/types";
import { createTestProjectStateResponse } from "@/test-utils/task-session-factory";
import {
	BackgroundTaskCreationUnconfirmedError,
	prepareBackgroundTaskCreation,
	submitBackgroundTaskCreation,
} from "./background-task-creation";

const { projectClient, executeTaskLifecycle, getTaskLifecycleOperation } = vi.hoisted(() => ({
	projectClient: vi.fn(),
	executeTaskLifecycle: vi.fn(),
	getTaskLifecycleOperation: vi.fn(),
}));
vi.mock("@/runtime/trpc-client", () => ({ getRuntimeTrpcClient: projectClient }));
vi.mock("@/runtime/project-state-query", async (importOriginal) => ({
	...(await importOriginal<typeof projectStateQuery>()),
	applyProjectBoardCommands: vi.fn(),
	fetchProjectState: vi.fn(),
}));

const save = vi.mocked(projectStateQuery.applyProjectBoardCommands);
const fetchState = vi.mocked(projectStateQuery.fetchProjectState);
const destination = "other-project";
const revision = 42;
type StartCommand = Extract<RuntimeTaskLifecycleCommand, { kind: "create_and_start" }>;

function state() {
	return createTestProjectStateResponse({ revision, repoPath: "/example/other-project" });
}

function prepare(overrides: Partial<Parameters<typeof prepareBackgroundTaskCreation>[0]> = {}) {
	return prepareBackgroundTaskCreation({
		projectId: destination,
		state: state(),
		prompts: ["   Write a release note   "],
		images: [],
		agentId: "codex",
		codexOptions: { model: "test-model", reasoningEffort: "high" },
		branchRef: "",
		defaultBranchRef: "main",
		useWorktree: true,
		branchName: "feature/release-note",
		createFeatureBranch: true,
		start: false,
		...overrides,
	});
}

function startResult(
	command: StartCommand,
	overrides: Partial<RuntimeTaskLifecycleResult> = {},
): RuntimeTaskLifecycleResult {
	return {
		ok: true,
		operation: {
			operationId: command.operationId,
			projectId: destination,
			taskId: command.task.taskId,
			taskCreatedAt: command.task.createdAt,
			kind: "create_and_start",
			status: "completed",
			phase: "finished",
			sourceColumnId: null,
			targetColumnId: "in_progress",
			acceptedBoardRevision: revision + 2,
			launchOperationId: command.operationId,
			outcomeCode: "completed",
			requestedAt: 1,
			updatedAt: 2,
			completedAt: 2,
		},
		state: state(),
		summary: null,
		...overrides,
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((complete) => {
		resolve = complete;
	});
	return { promise, resolve };
}

beforeEach(() => {
	vi.resetAllMocks();
	projectClient.mockReturnValue({
		runtime: {
			executeTaskLifecycle: { mutate: executeTaskLifecycle },
			getTaskLifecycleOperation: { query: getTaskLifecycleOperation },
		},
	});
});

describe("background task creation", () => {
	it("saves one task in Review on the destination revision, with its launch inputs", async () => {
		const images = [{ id: "image-1", data: "YQ==", mimeType: "image/png" }];
		const prepared = prepare({ images });
		images[0]!.data = "Yg==";
		save.mockImplementation(async (_projectId, envelope) => ({
			state: {
				...state(),
				board: reduceBoardCommands(state().board, envelope.commands).board,
				revision: revision + 1,
			},
			changed: true,
			acceptedChange: true,
			replayed: false,
		}));
		const { taskIds } = await submitBackgroundTaskCreation(prepared);
		expect(taskIds).toHaveLength(1);
		expect(save).toHaveBeenCalledExactlyOnceWith(destination, {
			commandId: expect.any(String),
			expectedRevision: revision,
			commands: [
				expect.objectContaining({
					kind: "create_task",
					columnId: "review",
					taskId: taskIds[0],
					createdAt: expect.any(Number),
					prompt: "Write a release note",
					images: [{ id: "image-1", data: "YQ==", mimeType: "image/png" }],
					agentId: "codex",
					codexOptions: { model: "test-model", reasoningEffort: "high" },
					baseRef: "main",
					useWorktree: true,
					branch: "feature/release-note",
				}),
			],
		});
		expect(projectClient).not.toHaveBeenCalled();
	});

	it("saves split prompts together in order without a shared feature branch or a stray provider's options", async () => {
		const prepared = prepare({
			prompts: ["  First  ", "  ", "Second"],
			agentId: "pi",
			piOptions: { model: { provider: "test-provider", id: "test-model" } },
			branchRef: "",
			defaultBranchRef: "",
			useWorktree: false,
		});
		save.mockResolvedValue({ state: state(), acceptedChange: true, changed: true, replayed: false });
		const { taskIds } = await submitBackgroundTaskCreation(prepared);
		expect(save).toHaveBeenCalledTimes(1);
		expect(new Set(taskIds).size).toBe(2);
		const calls = save.mock.calls[0]?.[1].commands;
		expect(calls?.map((command) => command.kind === "create_task" && command.prompt)).toEqual(["First", "Second"]);
		for (const command of calls ?? []) {
			expect(command).toMatchObject({
				agentId: "pi",
				piOptions: { model: { provider: "test-provider", id: "test-model" } },
				codexOptions: undefined,
				baseRef: "",
				useWorktree: false,
				branch: undefined,
			});
		}
	});

	it("rejects an invalid draft before submitting anything", () => {
		expect(() => prepare({ prompts: ["   "] })).toThrow("Enter a task prompt");
		expect(() => prepare({ prompts: ["First", "Second"], start: true })).toThrow("single task");
		expect(() => prepare({ projectId: " " })).toThrow("destination project is not available");
		expect(save).not.toHaveBeenCalled();
		expect(projectClient).not.toHaveBeenCalled();
	});

	it("replays the unchanged save envelope after a lost response and shares concurrent submissions", async () => {
		const prepared = prepare();
		save.mockRejectedValueOnce(new Error("response lost"));
		save.mockResolvedValueOnce({ state: state(), acceptedChange: true, changed: false, replayed: true });
		const first = submitBackgroundTaskCreation(prepared);
		const duplicate = submitBackgroundTaskCreation(prepared);
		expect(duplicate).toBe(first);
		await expect(first).resolves.toEqual({ taskIds: [expect.any(String)] });
		expect(save).toHaveBeenCalledTimes(2);
		expect(save.mock.calls[1]?.[1]).toBe(save.mock.calls[0]?.[1]);
	});

	it("confirms a lost save response from only the exact task identities in the destination", async () => {
		const prepared = prepare({ prompts: ["First", "Second"] });
		if (prepared.kind !== "save") throw new Error("Expected save");
		const { commands } = prepared.envelope;
		const board = reduceBoardCommands(state().board, commands).board;
		const wrongIdentityBoard = {
			columns: board.columns.map((column) => ({
				...column,
				cards: column.cards.map((card) => ({ ...card, createdAt: card.createdAt + 1 })),
			})),
		};
		save.mockRejectedValue(new Error("response lost"));
		fetchState
			.mockResolvedValueOnce({ ...state(), revision: revision + 1, board: wrongIdentityBoard })
			.mockResolvedValueOnce({ ...state(), revision: revision + 1, board });
		await expect(submitBackgroundTaskCreation(prepared)).rejects.toBeInstanceOf(
			BackgroundTaskCreationUnconfirmedError,
		);
		await expect(submitBackgroundTaskCreation(prepared)).resolves.toEqual({
			taskIds: commands.map((command) => command.taskId),
		});
		expect(fetchState.mock.calls).toEqual([[destination], [destination]]);
		for (const [projectId, envelope] of save.mock.calls) {
			expect(projectId).toBe(destination);
			expect(envelope).toBe(prepared.envelope);
		}
	});

	it("does not rebase a known initial save conflict", async () => {
		save.mockRejectedValueOnce(new projectStateQuery.ProjectStateConflictError(revision + 1));
		await expect(submitBackgroundTaskCreation(prepare())).rejects.toThrow("destination board changed");
		expect(save).toHaveBeenCalledTimes(1);
		expect(fetchState).not.toHaveBeenCalled();
	});

	it("starts through the project-scoped lifecycle operation and looks up the same ID after losing both responses", async () => {
		const prepared = prepare({ start: true, agentId: "claude", claudeOptions: { model: "opus", effort: "max" } });
		if (prepared.kind !== "start") throw new Error("Expected start");
		const { command } = prepared;
		executeTaskLifecycle.mockRejectedValue(new Error("response lost"));
		getTaskLifecycleOperation.mockResolvedValue(startResult(command));
		await expect(submitBackgroundTaskCreation(prepared)).resolves.toEqual({ taskIds: [command.task.taskId] });
		expect(projectClient).toHaveBeenCalledExactlyOnceWith(destination);
		expect(executeTaskLifecycle).toHaveBeenCalledTimes(2);
		expect(executeTaskLifecycle.mock.calls[0]?.[0]).toBe(command);
		expect(executeTaskLifecycle.mock.calls[1]?.[0]).toBe(command);
		expect(command).toMatchObject({
			kind: "create_and_start",
			expectedRevision: revision,
			task: { agentId: "claude", claudeOptions: { model: "opus", effort: "max" }, codexOptions: undefined },
		});
		expect(getTaskLifecycleOperation).toHaveBeenCalledExactlyOnceWith({ operationId: command.operationId });
		expect(save).not.toHaveBeenCalled();
	});

	it("stops destination-scoped progress lookups once an exact accepted card is verified", async () => {
		vi.useFakeTimers();
		try {
			const prepared = prepare({ start: true });
			if (prepared.kind !== "start") throw new Error("Expected start");
			const { command } = prepared;
			const mutation = deferred<RuntimeTaskLifecycleResult>();
			executeTaskLifecycle.mockReturnValue(mutation.promise);
			const completed = startResult(command);
			const accepted = {
				ok: false,
				operation: { ...completed.operation, status: "pending", phase: "running_setup", outcomeCode: null },
				state: {
					...state(),
					revision: revision + 2,
					board: reduceBoardCommands(state().board, [
						{ ...command.task, kind: "create_task", columnId: "in_progress" },
					]).board,
				},
				summary: null,
			} satisfies RuntimeTaskLifecycleResult;
			getTaskLifecycleOperation
				.mockResolvedValueOnce({ ...accepted, operation: { ...accepted.operation, taskCreatedAt: 0 } })
				.mockResolvedValueOnce(accepted);
			const onAccepted = vi.fn();
			const submitted = submitBackgroundTaskCreation(prepared, { onAccepted });
			expect(getTaskLifecycleOperation).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1000);
			expect(onAccepted).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(2000);
			expect(onAccepted).toHaveBeenCalledTimes(1);
			expect(getTaskLifecycleOperation).toHaveBeenCalledTimes(2);
			expect(getTaskLifecycleOperation).toHaveBeenLastCalledWith(
				{ operationId: command.operationId },
				{ signal: expect.any(AbortSignal) },
			);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(getTaskLifecycleOperation).toHaveBeenCalledTimes(2);
			mutation.resolve(completed);
			await expect(submitted).resolves.toEqual({ taskIds: [command.task.taskId] });
			expect(onAccepted).toHaveBeenCalledTimes(1);
			expect(executeTaskLifecycle).toHaveBeenCalledExactlyOnceWith(command);
			expect(projectClient).toHaveBeenCalledExactlyOnceWith(destination);
			expect(fetchState).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not report acceptance when a matching pending receipt is already compensating", async () => {
		vi.useFakeTimers();
		try {
			const prepared = prepare({ start: true });
			if (prepared.kind !== "start") throw new Error("Expected start");
			const { command } = prepared;
			const mutation = deferred<RuntimeTaskLifecycleResult>();
			const failed = startResult(command);
			executeTaskLifecycle.mockReturnValueOnce(mutation.promise);
			getTaskLifecycleOperation.mockResolvedValueOnce({
				...failed,
				ok: false,
				operation: { ...failed.operation, status: "pending", phase: "compensating", outcomeCode: null },
			});
			const onAccepted = vi.fn();
			const submitted = submitBackgroundTaskCreation(prepared, { onAccepted });
			await vi.advanceTimersByTimeAsync(8000);
			expect(onAccepted).not.toHaveBeenCalled();
			expect(getTaskLifecycleOperation).toHaveBeenCalledTimes(1);
			mutation.resolve({
				...failed,
				ok: false,
				operation: { ...failed.operation, status: "failed", outcomeCode: "session_start_failed" },
			});
			await expect(submitted).resolves.toMatchObject({ warning: expect.stringContaining("Start failed") });
			expect(onAccepted).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not report early acceptance when the mutation settles before the first progress read", async () => {
		vi.useFakeTimers();
		try {
			const prepared = prepare({ start: true });
			if (prepared.kind !== "start") throw new Error("Expected start");
			executeTaskLifecycle.mockResolvedValueOnce(startResult(prepared.command));
			const onAccepted = vi.fn();
			await expect(submitBackgroundTaskCreation(prepared, { onAccepted })).resolves.toEqual({
				taskIds: [prepared.command.task.taskId],
			});
			await vi.advanceTimersByTimeAsync(60_000);
			expect(onAccepted).not.toHaveBeenCalled();
			expect(getTaskLifecycleOperation).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["settled mutation", "status budget"] as const)(
		"cancels an outstanding advisory status lookup at the %s without repeating it",
		async (reason) => {
			vi.useFakeTimers();
			try {
				const prepared = prepare({ start: true });
				if (prepared.kind !== "start") throw new Error("Expected start");
				const { command } = prepared;
				const mutation = deferred<RuntimeTaskLifecycleResult>();
				const status = deferred<RuntimeTaskLifecycleResult | null>();
				executeTaskLifecycle.mockReturnValue(mutation.promise);
				getTaskLifecycleOperation.mockReturnValue(status.promise);
				const submitted = submitBackgroundTaskCreation(prepared);
				await vi.advanceTimersByTimeAsync(1000);
				const signal = getTaskLifecycleOperation.mock.calls[0]?.[1]?.signal;
				expect(signal?.aborted).toBe(false);
				await vi.advanceTimersByTimeAsync(10_000);
				expect(getTaskLifecycleOperation).toHaveBeenCalledTimes(1);
				if (reason === "status budget") {
					await vi.advanceTimersByTimeAsync(60_000);
					expect(signal?.aborted).toBe(true);
				}
				mutation.resolve(startResult(command));
				await expect(submitted).resolves.toEqual({ taskIds: [command.task.taskId] });
				expect(signal?.aborted).toBe(true);
				status.resolve(null);
				await vi.advanceTimersByTimeAsync(10_000);
				expect(getTaskLifecycleOperation).toHaveBeenCalledTimes(1);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it.each(["session_start_failed", "revision_conflict"] as const)(
		"reports %s after saving and does not create again",
		async (outcomeCode) => {
			const prepared = prepare({ start: true });
			if (prepared.kind !== "start") throw new Error("Expected start");
			const { command } = prepared;
			const board = reduceBoardCommands(state().board, [
				{ ...command.task, kind: "create_task", columnId: "review" },
			]).board;
			const receipt = startResult(command);
			executeTaskLifecycle.mockResolvedValue({
				...receipt,
				ok: false,
				operation: {
					...receipt.operation,
					status: "failed",
					outcomeCode,
					acceptedBoardRevision: outcomeCode === "revision_conflict" ? null : revision + 2,
				},
				state: { ...state(), board, revision: revision + 3 },
				error: "Install an available agent version.",
			} satisfies RuntimeTaskLifecycleResult);
			const result = await submitBackgroundTaskCreation(prepared);
			expect(result).toEqual({
				taskIds: [command.task.taskId],
				warning: expect.stringMatching(/Task saved.*Install an available agent version.*Review.*use Start/),
			});
			await expect(submitBackgroundTaskCreation(prepared)).resolves.toBe(result);
			expect(executeTaskLifecycle).toHaveBeenCalledTimes(1);
			expect(save).not.toHaveBeenCalled();
		},
	);

	it("does not claim the task was saved when Start failed before creating it", async () => {
		const prepared = prepare({ start: true });
		if (prepared.kind !== "start") throw new Error("Expected start");
		const receipt = startResult(prepared.command);
		executeTaskLifecycle.mockResolvedValue({
			...receipt,
			ok: false,
			operation: {
				...receipt.operation,
				status: "failed",
				outcomeCode: "revision_conflict",
				acceptedBoardRevision: null,
			},
			error: "The destination board changed.",
		} satisfies RuntimeTaskLifecycleResult);
		await expect(submitBackgroundTaskCreation(prepared)).rejects.toThrow("The destination board changed.");
	});

	it("does not accept a wrong-project receipt or a pending operation as a terminal result", async () => {
		const prepared = prepare({ start: true });
		if (prepared.kind !== "start") throw new Error("Expected start");
		const receipt = startResult(prepared.command);
		executeTaskLifecycle.mockRejectedValue(new Error("response lost"));
		getTaskLifecycleOperation
			.mockResolvedValueOnce({ ...receipt, operation: { ...receipt.operation, projectId: "current-project" } })
			.mockResolvedValueOnce({
				...receipt,
				ok: false,
				operation: { ...receipt.operation, status: "pending", outcomeCode: null },
			})
			.mockResolvedValueOnce(receipt);
		await expect(submitBackgroundTaskCreation(prepared)).rejects.toBeInstanceOf(
			BackgroundTaskCreationUnconfirmedError,
		);
		await expect(submitBackgroundTaskCreation(prepared)).rejects.toBeInstanceOf(
			BackgroundTaskCreationUnconfirmedError,
		);
		await expect(submitBackgroundTaskCreation(prepared)).resolves.toEqual({
			taskIds: [prepared.command.task.taskId],
		});
		expect(executeTaskLifecycle).toHaveBeenCalledTimes(2);
		expect(fetchState).not.toHaveBeenCalled();
	});

	it("can retry the exact Start intent if no operation exists and the board did not change", async () => {
		const prepared = prepare({ start: true });
		if (prepared.kind !== "start") throw new Error("Expected start");
		const { command } = prepared;
		executeTaskLifecycle
			.mockRejectedValueOnce(new Error("response lost"))
			.mockRejectedValueOnce(new Error("response lost"))
			.mockResolvedValueOnce(startResult(command));
		getTaskLifecycleOperation.mockResolvedValue(null);
		fetchState.mockResolvedValue(state());
		await expect(submitBackgroundTaskCreation(prepared)).rejects.toBeInstanceOf(
			BackgroundTaskCreationUnconfirmedError,
		);
		await expect(submitBackgroundTaskCreation(prepared)).resolves.toEqual({ taskIds: [command.task.taskId] });
		expect(executeTaskLifecycle).toHaveBeenCalledTimes(3);
		for (const [sentCommand] of executeTaskLifecycle.mock.calls) expect(sentCommand).toBe(command);
	});

	it("does not repeat Start if a later lookup cannot prove ownership and the destination board advanced", async () => {
		const prepared = prepare({ start: true });
		executeTaskLifecycle.mockRejectedValue(new Error("response lost"));
		getTaskLifecycleOperation.mockResolvedValue(null);
		fetchState.mockResolvedValue({ ...state(), revision: revision + 10 });
		await expect(submitBackgroundTaskCreation(prepared)).rejects.toBeInstanceOf(
			BackgroundTaskCreationUnconfirmedError,
		);
		await expect(submitBackgroundTaskCreation(prepared)).rejects.toBeInstanceOf(
			BackgroundTaskCreationUnconfirmedError,
		);
		expect(executeTaskLifecycle).toHaveBeenCalledTimes(2);
		expect(fetchState).toHaveBeenCalledExactlyOnceWith(destination);
	});
});
