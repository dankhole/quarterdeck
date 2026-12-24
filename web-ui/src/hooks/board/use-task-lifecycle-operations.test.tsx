import { applyProjectBoardCommands as reduceBoardCommands } from "@runtime-board-commands";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";

import {
	type PendingTaskLifecycleOperation,
	useTaskLifecycleOperations,
} from "@/hooks/board/use-task-lifecycle-operations";
import {
	clearCachedFileEditorTabs,
	getCachedFileEditorTabs,
	getFileEditorDrafts,
	registerFileEditorScope,
	setCachedFileEditorTabs,
} from "@/hooks/git/file-editor-cache";
import { createFileEditorTab } from "@/hooks/git/file-editor-workspace";
import {
	reconcileStartingActivityTasks,
	type StartingActivityTask,
	useStartingActivityTasks,
} from "@/hooks/inbox/starting-activity-store";
import { subscribeRuntimeConfigInvalidation } from "@/runtime/runtime-config-invalidation";
import { indexNotificationCardsFromBoard } from "@/runtime/runtime-notification-projects";
import type { RuntimeTaskLifecycleResult } from "@/runtime/types";
import { createTestProjectStateResponse, createTestTaskSessionSummary } from "@/test-utils/task-session-factory";
import { AUTHORITATIVE_REVISION_WAIT_TIMEOUT_MS, type TaskLifecycleCommandDraft } from "./task-lifecycle-operations";

const executeTaskLifecycleMutateMock = vi.hoisted(() => vi.fn());
const getTaskLifecycleOperationQueryMock = vi.hoisted(() => vi.fn());
const getRuntimeTrpcClientProjectMock = vi.hoisted(() => vi.fn());
const notifyErrorMock = vi.hoisted(() => vi.fn());
const showAppToastMock = vi.hoisted(() => vi.fn());
const resolveTaskStartGeometryMock = vi.hoisted(() => vi.fn());
const runtimeConnection = vi.hoisted(() => ({ isRuntimeDisconnected: false }));

vi.mock("@/providers/project-provider", () => ({
	useProjectNavigationContext: () => runtimeConnection,
}));

vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: (projectId: string) => {
		getRuntimeTrpcClientProjectMock(projectId);
		return {
			runtime: {
				executeTaskLifecycle: { mutate: executeTaskLifecycleMutateMock },
				getTaskLifecycleOperation: { query: getTaskLifecycleOperationQueryMock },
			},
		};
	},
}));

vi.mock("@/components/app-toaster", () => ({
	notifyError: notifyErrorMock,
	showAppToast: showAppToastMock,
}));

vi.mock("@/hooks/board/task-session-geometry", () => ({
	resolveTaskStartGeometry: resolveTaskStartGeometryMock,
}));

interface HookSnapshot {
	executeTaskLifecycle: ReturnType<typeof useTaskLifecycleOperations>["executeTaskLifecycle"];
	pendingTaskLifecycleById: Record<string, PendingTaskLifecycleOperation>;
	startingTasks: readonly StartingActivityTask[];
}

function HookHarness({
	currentProjectId = "project-1",
	flushBoardCommands,
	getAuthoritativeRevision,
	applyLifecycleProjectState,
	refreshProjectState,
	onSnapshot,
}: {
	currentProjectId?: string | null;
	flushBoardCommands: () => Promise<{ ok: boolean; message?: string }>;
	getAuthoritativeRevision: () => number | null;
	applyLifecycleProjectState: (state: ReturnType<typeof createTestProjectStateResponse>) => void;
	refreshProjectState: () => Promise<void>;
	onSnapshot: (snapshot: HookSnapshot) => void;
}): null {
	const result = useTaskLifecycleOperations({
		currentProjectId,
		flushBoardCommands,
		getAuthoritativeRevision,
		applyLifecycleProjectState,
		refreshProjectState,
	});
	const startingTasks = useStartingActivityTasks();
	useEffect(() => onSnapshot({ ...result, startingTasks }), [onSnapshot, result, startingTasks]);
	return null;
}

function createResult(overrides: Partial<RuntimeTaskLifecycleResult> = {}): RuntimeTaskLifecycleResult {
	const state = createTestProjectStateResponse({ revision: 8 });
	return {
		ok: true,
		operation: {
			operationId: "server-operation",
			projectId: "project-1",
			taskId: "task-1",
			taskCreatedAt: 1,
			kind: "start",
			status: "completed",
			phase: "finished",
			sourceColumnId: "review",
			targetColumnId: "in_progress",
			acceptedBoardRevision: 8,
			launchOperationId: "server-operation",
			outcomeCode: "completed",
			requestedAt: 10,
			updatedAt: 11,
			completedAt: 11,
		},
		state,
		summary: null,
		...overrides,
	};
}

function createDeferred<T>(): {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
} {
	let resolvePromise: ((value: T) => void) | undefined;
	let rejectPromise: ((error: unknown) => void) | undefined;
	const promise = new Promise<T>((resolve, reject) => {
		resolvePromise = resolve;
		rejectPromise = reject;
	});
	if (!resolvePromise || !rejectPromise) {
		throw new Error("Deferred promise was not initialized.");
	}
	return { promise, resolve: resolvePromise, reject: rejectPromise };
}

const createDraft = {
	kind: "create_and_start",
	startedAt: 1,
	task: { taskId: "task-1", createdAt: 1, prompt: "Fix the tests", baseRef: "main", agentId: "pi", useWorktree: true },
} satisfies TaskLifecycleCommandDraft;

function acceptedStartReceipt(operationId: string): RuntimeTaskLifecycleResult {
	const result = createResult();
	return {
		ok: false,
		operation: {
			...result.operation,
			kind: "create_and_start",
			operationId,
			launchOperationId: operationId,
			status: "pending",
			phase: "ensuring_worktree",
			acceptedBoardRevision: 9,
			outcomeCode: null,
			completedAt: null,
		},
		state: {
			...result.state,
			revision: 9,
			board: reduceBoardCommands(result.state.board, [
				{ ...createDraft.task, kind: "create_task", columnId: "in_progress" },
			]).board,
		},
		summary: null,
	};
}

function completedStartReceipt(accepted: RuntimeTaskLifecycleResult): RuntimeTaskLifecycleResult {
	return {
		...accepted,
		ok: true,
		operation: {
			...accepted.operation,
			status: "completed",
			phase: "finished",
			outcomeCode: "completed",
			completedAt: 11,
		},
		summary: createTestTaskSessionSummary({
			taskCreatedAt: createDraft.task.createdAt,
			launchOperationId: accepted.operation.operationId,
			agentId: "pi",
			startedAt: 10,
		}),
	};
}

const activityProjection = {
	projects: [{ id: "project-1" }],
	isRuntimeDisconnected: false,
	notificationProjects: {},
	hasVisibleSession: () => false,
};

describe("useTaskLifecycleOperations", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;
	let latestSnapshot: HookSnapshot | null;
	let flushBoardCommands: Mock<() => Promise<{ ok: boolean; message?: string }>>;
	let getAuthoritativeRevision: Mock<() => number | null>;
	let applyLifecycleProjectState: Mock<(state: ReturnType<typeof createTestProjectStateResponse>) => void>;
	let refreshProjectState: Mock<() => Promise<void>>;

	beforeEach(async () => {
		runtimeConnection.isRuntimeDisconnected = false;
		reconcileStartingActivityTasks(activityProjection);
		clearCachedFileEditorTabs();
		executeTaskLifecycleMutateMock.mockReset();
		getTaskLifecycleOperationQueryMock.mockReset();
		getRuntimeTrpcClientProjectMock.mockReset();
		notifyErrorMock.mockReset();
		showAppToastMock.mockReset();
		resolveTaskStartGeometryMock.mockReset();
		resolveTaskStartGeometryMock.mockResolvedValue({ cols: 132, rows: 38 });
		flushBoardCommands = vi.fn(async () => ({ ok: true }));
		getAuthoritativeRevision = vi.fn(() => 7);
		applyLifecycleProjectState = vi.fn();
		refreshProjectState = vi.fn(async () => {});
		latestSnapshot = null;
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		await act(async () => {
			root.render(
				<HookHarness
					flushBoardCommands={flushBoardCommands}
					getAuthoritativeRevision={getAuthoritativeRevision}
					applyLifecycleProjectState={applyLifecycleProjectState}
					refreshProjectState={refreshProjectState}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});
	});

	afterEach(() => {
		clearCachedFileEditorTabs();
		act(() => root.unmount());
		reconcileStartingActivityTasks({ ...activityProjection, isRuntimeDisconnected: true });
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it.each(["current", "new revision", "revision during geometry", "other project"] as const)(
		"uses a strict, exact edit revision for Save & Start (%s)",
		async (scenario) => {
			executeTaskLifecycleMutateMock.mockResolvedValueOnce(createResult());
			if (scenario === "new revision") getAuthoritativeRevision.mockReturnValue(8);
			if (scenario === "revision during geometry")
				resolveTaskStartGeometryMock.mockImplementationOnce(async () => {
					getAuthoritativeRevision.mockReturnValue(8);
					return { cols: 132, rows: 38 };
				});
			await act(async () => {
				await requireSnapshot(latestSnapshot).executeTaskLifecycle(
					{ kind: "start", taskId: "task-1", taskCreatedAt: 1, requireExactRevision: true },
					{
						startAtRevision: { projectId: scenario === "other project" ? "project-2" : "project-1", revision: 7 },
					},
				);
			});
			if (scenario === "current") {
				expect(executeTaskLifecycleMutateMock).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({
						kind: "start",
						taskId: "task-1",
						taskCreatedAt: 1,
						expectedRevision: 7,
						requireExactRevision: true,
					}),
				);
			} else expect(executeTaskLifecycleMutateMock).not.toHaveBeenCalled();
		},
	);

	function cacheEditorDraft(dirty = true, projectId = "project-1"): void {
		registerFileEditorScope("hidden", { projectId, taskId: "task-1", taskCreatedAt: 1 });
		const tab = createFileEditorTab("app.ts", {
			content: "disk",
			contentHash: "hash",
			language: "typescript",
			binary: false,
			truncated: false,
			size: 4,
		});
		setCachedFileEditorTabs("hidden", [{ ...tab, value: dirty ? "draft" : tab.value }]);
	}

	it.each(["project-1", "project-2"])(
		"scopes Activity Trash to the owning board with a draft in %s",
		async (draftProject) => {
			cacheEditorDraft(true, draftProject);
			executeTaskLifecycleMutateMock.mockResolvedValueOnce(createResult());
			await act(async () => {
				await requireSnapshot(latestSnapshot).executeTaskLifecycle(
					{ kind: "trash", taskId: "task-1", taskCreatedAt: 1, sourceColumnId: "review" },
					{ backgroundTrash: { projectId: "project-2", revision: 41 } },
				);
			});
			if (draftProject === "project-2") {
				expect(executeTaskLifecycleMutateMock).not.toHaveBeenCalled();
			} else {
				expect(flushBoardCommands).toHaveBeenCalledWith("project-2");
				expect(getRuntimeTrpcClientProjectMock).toHaveBeenCalledWith("project-2");
				expect(executeTaskLifecycleMutateMock).toHaveBeenCalledWith(
					expect.objectContaining({ kind: "trash", expectedRevision: 41 }),
				);
			}
			expect(getFileEditorDrafts()).toMatchObject([{ tab: { value: "draft" } }]);
			expect(getAuthoritativeRevision).not.toHaveBeenCalled();
			expect(refreshProjectState).not.toHaveBeenCalled();
			expect(applyLifecycleProjectState).not.toHaveBeenCalled();
		},
	);

	it("surfaces hidden unsaved tabs before trash dispatch and restores optimistic board presentation", async () => {
		cacheEditorDraft();
		await act(async () => {
			await requireSnapshot(latestSnapshot).executeTaskLifecycle({
				kind: "trash",
				taskId: "task-1",
				taskCreatedAt: 1,
				sourceColumnId: "review",
			});
		});
		expect(executeTaskLifecycleMutateMock).not.toHaveBeenCalled();
		expect(flushBoardCommands).not.toHaveBeenCalled();
		expect(refreshProjectState).toHaveBeenCalledOnce();
		expect(getFileEditorDrafts()).toMatchObject([{ tab: { value: "draft" } }]);
	});

	it("rechecks drafts created during the board-command flush before deletion", async () => {
		flushBoardCommands.mockImplementation(async () => {
			cacheEditorDraft();
			return { ok: true };
		});
		await act(async () => {
			await requireSnapshot(latestSnapshot).executeTaskLifecycle({
				kind: "delete",
				taskId: "task-1",
				taskCreatedAt: 1,
			});
		});
		expect(executeTaskLifecycleMutateMock).not.toHaveBeenCalled();
		expect(refreshProjectState).toHaveBeenCalledOnce();
		expect(getCachedFileEditorTabs("hidden")[0]?.value).toBe("draft");
	});

	it("prunes clean tabs only after a successful destructive response", async () => {
		cacheEditorDraft(false);
		executeTaskLifecycleMutateMock.mockResolvedValueOnce(
			createResult({ ok: false, error: "Cannot remove worktree" }),
		);
		await act(async () => {
			await requireSnapshot(latestSnapshot).executeTaskLifecycle({
				kind: "delete",
				taskId: "task-1",
				taskCreatedAt: 1,
			});
		});
		expect(getCachedFileEditorTabs("hidden")).toHaveLength(1);
		executeTaskLifecycleMutateMock.mockResolvedValueOnce(createResult());
		await act(async () => {
			await requireSnapshot(latestSnapshot).executeTaskLifecycle({
				kind: "delete",
				taskId: "task-1",
				taskCreatedAt: 1,
			});
		});
		expect(getCachedFileEditorTabs("hidden")).toEqual([]);
	});

	it("flushes first, sends one revisioned command, and applies the authoritative result", async () => {
		const deferred = createDeferred<RuntimeTaskLifecycleResult>();
		executeTaskLifecycleMutateMock.mockReturnValue(deferred.promise);
		let resultPromise: Promise<RuntimeTaskLifecycleResult | null> | null = null;
		await act(async () => {
			resultPromise = requireSnapshot(latestSnapshot).executeTaskLifecycle({
				kind: "start",
				taskId: "task-1",
				taskCreatedAt: 1,
			});
			await Promise.resolve();
		});

		expect(flushBoardCommands).toHaveBeenCalledOnce();
		expect(executeTaskLifecycleMutateMock).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "start",
				taskId: "task-1",
				taskCreatedAt: 1,
				expectedRevision: 7,
				cols: 132,
				rows: 38,
				operationId: expect.stringMatching(/^lifecycle:start:/),
			}),
		);
		expect(requireSnapshot(latestSnapshot).pendingTaskLifecycleById["task-1"]?.label).toBe("Starting agent");

		const response = createResult();
		await act(async () => {
			deferred.resolve(response);
			await resultPromise;
		});
		expect(applyLifecycleProjectState).toHaveBeenCalledWith(response.state);
		expect(requireSnapshot(latestSnapshot).pendingTaskLifecycleById).toEqual({});
		expect(notifyErrorMock).not.toHaveBeenCalled();
	});

	async function beginCreateAndStart() {
		const deferred = createDeferred<RuntimeTaskLifecycleResult>();
		executeTaskLifecycleMutateMock.mockReturnValue(deferred.promise);
		let pending: Promise<RuntimeTaskLifecycleResult | null> | undefined;
		await act(async () => {
			pending = requireSnapshot(latestSnapshot).executeTaskLifecycle(createDraft);
		});
		const operationId =
			requireSnapshot(latestSnapshot).pendingTaskLifecycleById[createDraft.task.taskId]?.operationId;
		if (!operationId) throw new Error("Expected a pending Create and Start operation.");
		return { deferred, pending, accepted: acceptedStartReceipt(operationId) };
	}

	it("shows Starting only from the exact accepted board move and preserves it until the matching projection", async () => {
		vi.useFakeTimers();
		try {
			const { deferred, pending, accepted } = await beginCreateAndStart();
			const empty = requireSnapshot(latestSnapshot).startingTasks;
			expect(empty).toEqual([]);
			getTaskLifecycleOperationQueryMock
				.mockResolvedValueOnce({
					...accepted,
					operation: { ...accepted.operation, phase: "board_transition", acceptedBoardRevision: null },
				})
				.mockResolvedValueOnce({
					...accepted,
					operation: { ...accepted.operation, projectId: "another-project" },
				})
				.mockResolvedValueOnce({ ...accepted, state: { ...accepted.state, revision: 8 } })
				.mockResolvedValue(accepted);
			await act(async () => vi.advanceTimersByTimeAsync(4000));
			expect(getTaskLifecycleOperationQueryMock).toHaveBeenCalledTimes(3);
			expect(requireSnapshot(latestSnapshot).startingTasks).toBe(empty);
			await act(async () => vi.advanceTimersByTimeAsync(1000));
			expect(getTaskLifecycleOperationQueryMock).toHaveBeenCalledTimes(4);
			expect(getTaskLifecycleOperationQueryMock).toHaveBeenLastCalledWith(
				{ operationId: accepted.operation.operationId },
				{ signal: expect.any(AbortSignal) },
			);
			const starting = requireSnapshot(latestSnapshot).startingTasks;
			expect(starting).toEqual([
				{
					projectId: "project-1",
					taskId: "task-1",
					taskCreatedAt: 1,
					operationId: accepted.operation.operationId,
					acceptedBoardRevision: 9,
					title: "Fix the tests",
					agentId: "pi",
					useWorktree: true,
				},
			]);
			const completed = completedStartReceipt(accepted);
			await act(async () => {
				deferred.resolve(completed);
				await pending;
			});
			expect(requireSnapshot(latestSnapshot).startingTasks).toBe(starting);
			if (!completed.summary) throw new Error("Expected a launched session.");
			const sessions = { "task-1": completed.summary };
			const cards = indexNotificationCardsFromBoard(accepted.state.board);
			act(() => {
				reconcileStartingActivityTasks({
					...activityProjection,
					notificationProjects: { "project-1": { cards, sessions } },
					hasVisibleSession: () => true,
				});
			});
			expect(requireSnapshot(latestSnapshot).startingTasks).toBe(empty);
			expect(applyLifecycleProjectState).toHaveBeenCalledExactlyOnceWith(completed.state);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["compensation", "disconnect", "session before receipt"] as const)(
		"does not resurrect Starting after %s",
		async (scenario) => {
			vi.useFakeTimers();
			try {
				const { deferred, pending, accepted } = await beginCreateAndStart();
				const completed = completedStartReceipt(accepted);
				if (!completed.summary) throw new Error("Expected a launched session.");
				if (scenario === "session before receipt") {
					act(() => {
						reconcileStartingActivityTasks({
							...activityProjection,
							notificationProjects: { "project-1": { sessions: { "task-1": completed.summary! } } },
							hasVisibleSession: () => true,
						});
					});
				}
				getTaskLifecycleOperationQueryMock.mockResolvedValue(accepted);
				await act(async () => vi.advanceTimersByTimeAsync(1000));
				expect(requireSnapshot(latestSnapshot).startingTasks).toHaveLength(
					scenario === "session before receipt" ? 0 : 1,
				);
				if (scenario === "disconnect") {
					act(() => {
						reconcileStartingActivityTasks({ ...activityProjection, isRuntimeDisconnected: true });
						reconcileStartingActivityTasks(activityProjection);
					});
				} else if (scenario === "compensation") {
					getTaskLifecycleOperationQueryMock.mockResolvedValueOnce({
						...accepted,
						operation: { ...accepted.operation, phase: "compensating" },
					});
					await act(async () => vi.advanceTimersByTimeAsync(1000));
				}
				// A delayed receipt or completion from the retired action cannot bring the row back.
				await act(async () => vi.advanceTimersByTimeAsync(1000));
				expect(requireSnapshot(latestSnapshot).startingTasks).toEqual([]);
				await act(async () => {
					deferred.resolve(completed);
					await pending;
				});
				expect(requireSnapshot(latestSnapshot).startingTasks).toEqual([]);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("expires a verified launch if its notification never arrives", async () => {
		vi.useFakeTimers();
		try {
			const { deferred, pending, accepted } = await beginCreateAndStart();
			await act(async () => {
				deferred.resolve(completedStartReceipt(accepted));
				await pending;
			});
			expect(requireSnapshot(latestSnapshot).startingTasks).toHaveLength(1);
			await act(async () => vi.advanceTimersByTimeAsync(5000));
			expect(requireSnapshot(latestSnapshot).startingTasks).toEqual([]);
			expect(getTaskLifecycleOperationQueryMock).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("treats a recovered pending Create and Start receipt as unconfirmed after lost responses", async () => {
		executeTaskLifecycleMutateMock.mockRejectedValue(new Error("connection closed"));
		getTaskLifecycleOperationQueryMock.mockImplementation(async ({ operationId }) =>
			acceptedStartReceipt(operationId),
		);
		await act(async () => {
			await requireSnapshot(latestSnapshot).executeTaskLifecycle(createDraft);
		});
		expect(requireSnapshot(latestSnapshot).startingTasks).toEqual([]);
		expect(executeTaskLifecycleMutateMock).toHaveBeenCalledTimes(2);
		expect(refreshProjectState).toHaveBeenCalledOnce();
		expect(applyLifecycleProjectState).not.toHaveBeenCalled();
		expect(notifyErrorMock).toHaveBeenCalledWith("Could not confirm the task action: connection closed", undefined);
	});

	it.each([
		["start", "Worktree ready. Agent started."],
		["restore", "Worktree ready. Task restored to Review."],
	] as const)("shows durable setup progress and describes completion for %s", async (kind, message) => {
		vi.useFakeTimers();
		try {
			const deferred = createDeferred<RuntimeTaskLifecycleResult>();
			executeTaskLifecycleMutateMock.mockReturnValue(deferred.promise);
			let resultPromise: Promise<RuntimeTaskLifecycleResult | null> | undefined;
			await act(async () => {
				resultPromise = requireSnapshot(latestSnapshot).executeTaskLifecycle({
					kind,
					taskId: "task-1",
					taskCreatedAt: 1,
				});
			});
			const operationId = requireSnapshot(latestSnapshot).pendingTaskLifecycleById["task-1"]?.operationId;
			if (!operationId) throw new Error("Expected a pending task operation.");
			getTaskLifecycleOperationQueryMock.mockResolvedValue(
				createResult({
					operation: { ...createResult().operation, kind, operationId, status: "pending", phase: "running_setup" },
				}),
			);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(1000);
			});
			expect(requireSnapshot(latestSnapshot).pendingTaskLifecycleById["task-1"]?.label).toBe(
				"Running worktree setup script",
			);
			expect(showAppToastMock).toHaveBeenCalledWith(
				expect.objectContaining({ message: "Running worktree setup script…" }),
				operationId,
			);
			expect(applyLifecycleProjectState).not.toHaveBeenCalled();
			await act(async () => {
				deferred.resolve(createResult({ operation: { ...createResult().operation, kind } }));
				await resultPromise;
			});
			expect(showAppToastMock).toHaveBeenLastCalledWith({ intent: "success", message }, operationId);
			expect(requireSnapshot(latestSnapshot).pendingTaskLifecycleById).toEqual({});
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["handoff", "disconnect", "unmount", "expiry"] as const)(
		"aborts an in-flight advisory read on %s without aborting the mutation",
		async (reason) => {
			vi.useFakeTimers();
			try {
				const lookup = createDeferred<RuntimeTaskLifecycleResult>();
				getTaskLifecycleOperationQueryMock.mockReturnValue(lookup.promise);
				const { deferred, pending, accepted } = await beginCreateAndStart();
				const completed = completedStartReceipt(accepted);
				if (!completed.summary) throw new Error("Expected a launched session.");
				const sessions = { "task-1": completed.summary };
				await act(async () => vi.advanceTimersByTimeAsync(50_000));
				expect(getTaskLifecycleOperationQueryMock).toHaveBeenCalledTimes(1);
				const signal = getTaskLifecycleOperationQueryMock.mock.calls[0]?.[1]?.signal;
				expect(signal?.aborted).toBe(false);
				if (reason === "disconnect") {
					runtimeConnection.isRuntimeDisconnected = true;
					await act(async () => {
						root.render(
							<HookHarness
								flushBoardCommands={flushBoardCommands}
								getAuthoritativeRevision={getAuthoritativeRevision}
								applyLifecycleProjectState={applyLifecycleProjectState}
								refreshProjectState={refreshProjectState}
								onSnapshot={(value) => {
									latestSnapshot = value;
								}}
							/>,
						);
					});
				} else if (reason === "handoff") {
					act(() =>
						reconcileStartingActivityTasks({
							...activityProjection,
							notificationProjects: { "project-1": { sessions } },
							hasVisibleSession: () => true,
						}),
					);
				} else if (reason === "unmount") {
					act(() => root.render(null));
				} else {
					await act(async () => vi.advanceTimersByTimeAsync(15 * 60_000));
				}
				expect(signal?.aborted).toBe(true);
				await act(async () => {
					lookup.resolve({ ...accepted, operation: { ...accepted.operation, phase: "running_setup" } });
					await vi.advanceTimersByTimeAsync(60_000);
				});
				expect(getTaskLifecycleOperationQueryMock).toHaveBeenCalledTimes(1);
				expect(showAppToastMock).not.toHaveBeenCalled();
				expect(applyLifecycleProjectState).not.toHaveBeenCalled();
				await act(async () => {
					deferred.resolve(completed);
					await pending;
				});
				expect(executeTaskLifecycleMutateMock).toHaveBeenCalledTimes(1);
				expect(applyLifecycleProjectState).toHaveBeenCalledExactlyOnceWith(completed.state);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("aborts advisory Start progress before the existing recovery lookup", async () => {
		vi.useFakeTimers();
		try {
			const mutation = createDeferred<RuntimeTaskLifecycleResult>();
			const advisory = createDeferred<RuntimeTaskLifecycleResult>();
			executeTaskLifecycleMutateMock
				.mockReturnValueOnce(mutation.promise)
				.mockRejectedValueOnce(new Error("Still offline"));
			getTaskLifecycleOperationQueryMock.mockReturnValueOnce(advisory.promise).mockResolvedValueOnce(createResult());
			let pending: Promise<RuntimeTaskLifecycleResult | null> | undefined;
			await act(async () => {
				pending = requireSnapshot(latestSnapshot).executeTaskLifecycle({
					kind: "start",
					taskId: "task-1",
					taskCreatedAt: 1,
				});
			});
			await act(async () => vi.advanceTimersByTimeAsync(1000));
			const first = getTaskLifecycleOperationQueryMock.mock.calls[0];
			const signal = first?.[1]?.signal;
			expect(signal?.aborted).toBe(false);
			await act(async () => {
				mutation.reject(new Error("Lost response"));
				await pending;
			});
			expect(signal?.aborted).toBe(true);
			expect(getTaskLifecycleOperationQueryMock).toHaveBeenLastCalledWith(first?.[0]);
			expect(getTaskLifecycleOperationQueryMock).toHaveBeenCalledTimes(2);
			expect(executeTaskLifecycleMutateMock).toHaveBeenCalledTimes(2);
			expect(applyLifecycleProjectState).toHaveBeenCalledExactlyOnceWith(createResult().state);
		} finally {
			vi.useRealTimers();
		}
	});

	it("backs off repeated setup reads while retaining progress and terminal feedback", async () => {
		vi.useFakeTimers();
		try {
			const { deferred, pending, accepted } = await beginCreateAndStart();
			getTaskLifecycleOperationQueryMock.mockResolvedValue({
				...accepted,
				operation: { ...accepted.operation, phase: "running_setup" },
			});
			await act(async () => vi.advanceTimersByTimeAsync(30_000));
			expect(getTaskLifecycleOperationQueryMock).toHaveBeenCalledTimes(6);
			expect(requireSnapshot(latestSnapshot).pendingTaskLifecycleById["task-1"]?.label).toBe(
				"Running worktree setup script",
			);
			const completed = completedStartReceipt(accepted);
			await act(async () => {
				deferred.resolve(completed);
				await pending;
				await vi.advanceTimersByTimeAsync(60_000);
			});
			expect(getTaskLifecycleOperationQueryMock).toHaveBeenCalledTimes(6);
			expect(showAppToastMock).toHaveBeenLastCalledWith(
				{ intent: "success", message: "Worktree ready. Agent started." },
				accepted.operation.operationId,
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not send a lifecycle operation when pending board commands fail to flush", async () => {
		flushBoardCommands.mockResolvedValue({ ok: false, message: "revision conflict" });
		await act(async () => {
			await requireSnapshot(latestSnapshot).executeTaskLifecycle({
				kind: "trash",
				taskId: "task-1",
				taskCreatedAt: 1,
				sourceColumnId: "review",
			});
		});

		expect(executeTaskLifecycleMutateMock).not.toHaveBeenCalled();
		expect(notifyErrorMock).toHaveBeenCalledWith("revision conflict", undefined);
	});

	it("retries an ambiguous response with the same operation ID then recovers by status", async () => {
		const recovered = createResult();
		executeTaskLifecycleMutateMock
			.mockRejectedValueOnce(new Error("connection closed"))
			.mockRejectedValueOnce(new Error("still disconnected"));
		getTaskLifecycleOperationQueryMock.mockResolvedValue(recovered);

		await act(async () => {
			await requireSnapshot(latestSnapshot).executeTaskLifecycle({
				kind: "restore",
				taskId: "task-1",
				taskCreatedAt: 1,
			});
		});

		expect(executeTaskLifecycleMutateMock).toHaveBeenCalledTimes(2);
		expect(executeTaskLifecycleMutateMock.mock.calls[0]?.[0]).toEqual(
			executeTaskLifecycleMutateMock.mock.calls[1]?.[0],
		);
		const operationId = executeTaskLifecycleMutateMock.mock.calls[0]?.[0].operationId;
		expect(getTaskLifecycleOperationQueryMock).toHaveBeenCalledWith({ operationId });
		expect(applyLifecycleProjectState).toHaveBeenCalledWith(recovered.state);
		expect(notifyErrorMock).not.toHaveBeenCalled();
	});

	it("refreshes displayed agent availability after a failed resume", async () => {
		const refresh = vi.fn();
		const unsubscribe = subscribeRuntimeConfigInvalidation(refresh);
		try {
			const failed = createResult({
				ok: false,
				error: "Unsupported Pi version",
				operation: {
					...createResult().operation,
					kind: "restart",
					status: "failed",
					outcomeCode: "session_start_failed",
				},
			});
			executeTaskLifecycleMutateMock.mockResolvedValue(failed);
			await act(async () => {
				await requireSnapshot(latestSnapshot).executeTaskLifecycle({
					kind: "restart",
					taskId: "task-1",
					taskCreatedAt: 1,
					sessionInstanceId: "stopped",
				});
			});
			expect(refresh).toHaveBeenCalledOnce();
			expect(notifyErrorMock).toHaveBeenCalledWith(failed.error, undefined);
		} finally {
			unsubscribe();
		}
	});

	it("hydrates authoritative failure state and shows one typed error", async () => {
		const failed = createResult({
			ok: false,
			error: "Task session did not exit before the timeout.",
			operation: {
				...createResult().operation,
				status: "failed",
				outcomeCode: "stop_timed_out",
			},
		});
		executeTaskLifecycleMutateMock.mockResolvedValue(failed);

		await act(async () => {
			await requireSnapshot(latestSnapshot).executeTaskLifecycle({
				kind: "delete",
				taskId: "task-1",
				taskCreatedAt: 1,
			});
		});

		expect(applyLifecycleProjectState).toHaveBeenCalledWith(failed.state);
		expect(notifyErrorMock).toHaveBeenCalledOnce();
		expect(notifyErrorMock).toHaveBeenCalledWith(
			"The agent did not stop in time. No workspace cleanup was performed.",
			{ key: showAppToastMock.mock.calls[0]?.[1] },
		);
		expect(showAppToastMock).toHaveBeenCalledOnce();
	});

	it("refreshes authoritative state when neither the response nor operation status can be recovered", async () => {
		executeTaskLifecycleMutateMock.mockRejectedValue(new Error("connection closed"));
		getTaskLifecycleOperationQueryMock.mockResolvedValue(null);

		await act(async () => {
			await requireSnapshot(latestSnapshot).executeTaskLifecycle({
				kind: "restore",
				taskId: "task-1",
				taskCreatedAt: 1,
			});
		});

		expect(refreshProjectState).toHaveBeenCalledOnce();
		expect(applyLifecycleProjectState).not.toHaveBeenCalled();
		expect(notifyErrorMock).toHaveBeenCalledWith("Could not confirm the task action: connection closed", undefined);
	});

	it("acknowledges deletion before flushing and replaces its progress toast only after authoritative completion", async () => {
		const flush = createDeferred<{ ok: boolean }>();
		const response = createDeferred<RuntimeTaskLifecycleResult>();
		flushBoardCommands.mockReturnValue(flush.promise);
		executeTaskLifecycleMutateMock.mockReturnValue(response.promise);
		const draft = { kind: "delete" as const, taskId: "task-1", taskCreatedAt: 1 };
		let pending: Promise<RuntimeTaskLifecycleResult | null> | null = null;
		let duplicate: Promise<RuntimeTaskLifecycleResult | null> | null = null;

		await act(async () => {
			pending = requireSnapshot(latestSnapshot).executeTaskLifecycle(draft);
			duplicate = requireSnapshot(latestSnapshot).executeTaskLifecycle(draft);
		});
		const toastKey = showAppToastMock.mock.calls[0]?.[1];
		expect(toastKey).toMatch(/^lifecycle:delete:/);
		expect(showAppToastMock).toHaveBeenCalledExactlyOnceWith(
			{ message: "Deleting task permanently…", timeout: Infinity },
			toastKey,
		);
		expect(executeTaskLifecycleMutateMock).not.toHaveBeenCalled();

		await act(async () => flush.resolve({ ok: true }));
		expect(executeTaskLifecycleMutateMock).toHaveBeenCalledOnce();
		expect(showAppToastMock).toHaveBeenCalledOnce();
		expect(applyLifecycleProjectState).not.toHaveBeenCalled();

		const result = createResult({ operation: { ...createResult().operation, kind: "delete" } });
		applyLifecycleProjectState.mockImplementation(() => {
			expect(showAppToastMock).toHaveBeenCalledOnce();
		});
		await act(async () => {
			response.resolve(result);
			await Promise.all([pending, duplicate]);
		});
		expect(applyLifecycleProjectState).toHaveBeenCalledWith(result.state);
		expect(showAppToastMock).toHaveBeenCalledTimes(2);
		expect(showAppToastMock).toHaveBeenLastCalledWith(
			{ intent: "success", message: "Task permanently deleted." },
			toastKey,
		);
		expect(requireSnapshot(latestSnapshot).pendingTaskLifecycleById).toEqual({});
	});

	it.each(["flush", "loading", "connection"] as const)(
		"replaces delete progress with an error on %s failure",
		async (failure) => {
			if (failure === "flush") flushBoardCommands.mockResolvedValue({ ok: false, message: "revision conflict" });
			if (failure === "connection") {
				executeTaskLifecycleMutateMock.mockRejectedValue(new Error("connection closed"));
				getTaskLifecycleOperationQueryMock.mockResolvedValue(null);
			}
			if (failure !== "loading") {
				await act(async () => {
					await requireSnapshot(latestSnapshot).executeTaskLifecycle({
						kind: "delete",
						taskId: "task-1",
						taskCreatedAt: 1,
					});
				});
			} else {
				// "The project is still loading" now waits (bounded) for the first
				// authoritative revision instead of failing instantly; advance past
				// that bounded wait with fake timers rather than a real 15s delay.
				getAuthoritativeRevision.mockReturnValue(null);
				// The bounded wait keeps the operation "pending" for its duration, long
				// enough for the progress-poll interval to tick; give it a harmless response.
				getTaskLifecycleOperationQueryMock.mockResolvedValue(null);
				vi.useFakeTimers();
				try {
					let resultPromise: Promise<RuntimeTaskLifecycleResult | null> | undefined;
					await act(async () => {
						resultPromise = requireSnapshot(latestSnapshot).executeTaskLifecycle({
							kind: "delete",
							taskId: "task-1",
							taskCreatedAt: 1,
						});
					});
					await act(async () => {
						await vi.advanceTimersByTimeAsync(AUTHORITATIVE_REVISION_WAIT_TIMEOUT_MS);
						await resultPromise;
					});
				} finally {
					vi.useRealTimers();
				}
			}
			expect(showAppToastMock).toHaveBeenCalledOnce();
			expect(notifyErrorMock).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
				key: showAppToastMock.mock.calls[0]?.[1],
			});
			expect(requireSnapshot(latestSnapshot).pendingTaskLifecycleById).toEqual({});
		},
	);

	it("replaces delete progress with cleanup warnings instead of hiding them behind a success toast", async () => {
		executeTaskLifecycleMutateMock.mockResolvedValue(createResult({ warning: "Branch cleanup needs attention." }));
		await act(async () => {
			await requireSnapshot(latestSnapshot).executeTaskLifecycle({
				kind: "delete",
				taskId: "task-1",
				taskCreatedAt: 1,
			});
		});
		expect(showAppToastMock).toHaveBeenCalledTimes(2);
		expect(showAppToastMock).toHaveBeenLastCalledWith(
			expect.objectContaining({ intent: "warning", message: "Branch cleanup needs attention.", timeout: 7000 }),
			showAppToastMock.mock.calls[0]?.[1],
		);
	});

	it("coalesces duplicate gestures for one task while the first operation is pending", async () => {
		const deferred = createDeferred<RuntimeTaskLifecycleResult>();
		executeTaskLifecycleMutateMock.mockReturnValue(deferred.promise);
		const draft = { kind: "start" as const, taskId: "task-1", taskCreatedAt: 1 };
		let first: Promise<RuntimeTaskLifecycleResult | null> | null = null;
		let duplicate: Promise<RuntimeTaskLifecycleResult | null> | null = null;
		await act(async () => {
			first = requireSnapshot(latestSnapshot).executeTaskLifecycle(draft);
			duplicate = requireSnapshot(latestSnapshot).executeTaskLifecycle(draft);
			await Promise.resolve();
		});
		deferred.resolve(createResult());
		let results: Array<RuntimeTaskLifecycleResult | null> = [];
		await act(async () => {
			results = await Promise.all([first, duplicate]);
		});

		expect(results[0]).toEqual(results[1]);
		expect(flushBoardCommands).toHaveBeenCalledOnce();
		expect(executeTaskLifecycleMutateMock).toHaveBeenCalledOnce();
	});

	it("does not join pending Restore when Start is requested for the same task", async () => {
		const deferred = createDeferred<RuntimeTaskLifecycleResult>();
		executeTaskLifecycleMutateMock.mockReturnValue(deferred.promise);
		const identity = { taskId: "task-1", taskCreatedAt: 1 };
		let restore: Promise<RuntimeTaskLifecycleResult | null> | undefined;
		await act(async () => {
			const snapshot = requireSnapshot(latestSnapshot);
			restore = snapshot.executeTaskLifecycle({ kind: "restore", ...identity });
			expect(await snapshot.executeTaskLifecycle({ kind: "start", ...identity })).toBeNull();
		});
		expect(executeTaskLifecycleMutateMock).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ kind: "restore" }),
		);
		expect(resolveTaskStartGeometryMock).not.toHaveBeenCalled();
		await act(async () => {
			deferred.resolve(createResult({ operation: { ...createResult().operation, kind: "restore" } }));
			await restore;
		});
	});

	it("keeps same-id lifecycle operations isolated across project switches", async () => {
		const firstDeferred = createDeferred<RuntimeTaskLifecycleResult>();
		const secondDeferred = createDeferred<RuntimeTaskLifecycleResult>();
		executeTaskLifecycleMutateMock
			.mockReturnValueOnce(firstDeferred.promise)
			.mockReturnValueOnce(secondDeferred.promise);
		const draft = { kind: "start" as const, taskId: "shared-task", taskCreatedAt: 1 };
		let first: Promise<RuntimeTaskLifecycleResult | null> | null = null;
		let second: Promise<RuntimeTaskLifecycleResult | null> | null = null;

		await act(async () => {
			first = requireSnapshot(latestSnapshot).executeTaskLifecycle(draft);
			await Promise.resolve();
		});
		expect(requireSnapshot(latestSnapshot).pendingTaskLifecycleById["shared-task"]).toBeDefined();

		await act(async () => {
			root.render(
				<HookHarness
					currentProjectId="project-2"
					flushBoardCommands={flushBoardCommands}
					getAuthoritativeRevision={getAuthoritativeRevision}
					applyLifecycleProjectState={applyLifecycleProjectState}
					refreshProjectState={refreshProjectState}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});
		expect(requireSnapshot(latestSnapshot).pendingTaskLifecycleById).toEqual({});

		await act(async () => {
			second = requireSnapshot(latestSnapshot).executeTaskLifecycle(draft);
			await Promise.resolve();
		});
		expect(getRuntimeTrpcClientProjectMock.mock.calls.map(([projectId]) => projectId)).toEqual([
			"project-1",
			"project-2",
		]);
		expect(executeTaskLifecycleMutateMock).toHaveBeenCalledTimes(2);
		expect(requireSnapshot(latestSnapshot).pendingTaskLifecycleById["shared-task"]).toBeDefined();

		await act(async () => {
			firstDeferred.resolve(createResult());
			await first;
		});
		expect(requireSnapshot(latestSnapshot).pendingTaskLifecycleById["shared-task"]).toBeDefined();

		await act(async () => {
			secondDeferred.resolve(
				createResult({
					operation: { ...createResult().operation, projectId: "project-2", taskId: "shared-task" },
				}),
			);
			await second;
		});
		expect(requireSnapshot(latestSnapshot).pendingTaskLifecycleById).toEqual({});
	});
});

function requireSnapshot(snapshot: HookSnapshot | null): HookSnapshot {
	if (!snapshot) {
		throw new Error("Expected a hook snapshot.");
	}
	return snapshot;
}
