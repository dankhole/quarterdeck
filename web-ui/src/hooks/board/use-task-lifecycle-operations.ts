import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { notifyError, showAppToast } from "@/components/app-toaster";
import { resolveTaskStartGeometry } from "@/hooks/board/task-session-geometry";
import { guardFileEditorScopes, retireFileEditorScopes } from "@/hooks/git/file-editor-cache";
import { observeCreateAndStartActivity, type StartingActivityObservation } from "@/hooks/inbox/starting-activity-store";
import type { FlushProjectBoardCommandsResult } from "@/hooks/project/use-project-sync";
import { useProjectNavigationContext } from "@/providers/project-provider";
import { invalidateRuntimeConfig } from "@/runtime/runtime-config-invalidation";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeProjectStateResponse,
	RuntimeTaskLifecycleCommand,
	RuntimeTaskLifecycleOperationPhase,
	RuntimeTaskLifecycleResult,
} from "@/runtime/types";
import { createClientLogger } from "@/utils/client-logger";
import { toErrorMessage } from "@/utils/to-error-message";
import {
	createTaskLifecycleOperationId,
	createTaskLifecycleScopeKey,
	getTaskLifecycleFailureMessage,
	getTaskLifecyclePendingLabel,
	type TaskLifecycleCommandDraft,
	waitForAuthoritativeRevision,
} from "./task-lifecycle-operations";
import { type ClearTrash, useClearTrashOperation } from "./use-clear-trash-operation";

const log = createClientLogger("task-lifecycle");

export interface PendingTaskLifecycleOperation {
	operationId: string;
	kind: RuntimeTaskLifecycleCommand["kind"];
	label: string;
}

interface ScopedPendingTaskLifecycleOperation extends PendingTaskLifecycleOperation {
	projectId: string;
	taskId: string;
}

interface UseTaskLifecycleOperationsInput {
	currentProjectId: string | null;
	/** Display name of the current project, for the Clear Trash aggregate toast. */
	projectName?: string | null;
	flushBoardCommands: (projectId?: string) => Promise<FlushProjectBoardCommandsResult>;
	getAuthoritativeRevision: () => number | null;
	applyLifecycleProjectState: (state: RuntimeProjectStateResponse) => void;
	refreshProjectState: (options?: { restoreLifecyclePresentation?: boolean }) => Promise<void>;
}

export interface UseTaskLifecycleOperationsResult {
	clearTrash: ClearTrash;
	executeTaskLifecycle: (
		draft: TaskLifecycleCommandDraft,
		options?:
			| { startAtRevision: { projectId: string; revision: number }; backgroundTrash?: never }
			| { backgroundTrash: { projectId: string; revision: number }; startAtRevision?: never },
	) => Promise<RuntimeTaskLifecycleResult | null>;
	pendingTaskLifecycleById: Record<string, PendingTaskLifecycleOperation>;
}

async function sendLifecycleCommand(
	projectId: string,
	command: RuntimeTaskLifecycleCommand,
	stopProgress: () => void,
): Promise<RuntimeTaskLifecycleResult> {
	const client = getRuntimeTrpcClient(projectId);
	try {
		return await client.runtime.executeTaskLifecycle.mutate(command);
	} catch (firstError) {
		log.warn("task lifecycle response was ambiguous; retrying with the same operation id", {
			projectId,
			taskId: command.kind === "create_and_start" ? command.task.taskId : command.taskId,
			operationId: command.operationId,
			operationKind: command.kind,
			error: toErrorMessage(firstError),
		});
		try {
			return await client.runtime.executeTaskLifecycle.mutate(command);
		} catch (retryError) {
			stopProgress();
			const recovered = await client.runtime.getTaskLifecycleOperation.query({
				operationId: command.operationId,
			});
			// A pending Create and Start receipt confirms neither launch nor failure.
			if (recovered && (command.kind !== "create_and_start" || recovered.operation.status !== "pending")) {
				return recovered;
			}
			throw retryError;
		}
	}
}

const PROGRESS_INTERVAL_MS = 1000;
const PROGRESS_MAX_INTERVAL_MS = 8000;
// Setup scripts alone can run for ten minutes. This limits advisory reads, not lifecycle work.
const PROGRESS_BUDGET_MS = 15 * 60_000;

function watchLifecycleProgress({
	projectId,
	command,
	handoffSignal,
	onReceipt,
}: {
	projectId: string;
	command: RuntimeTaskLifecycleCommand;
	handoffSignal?: AbortSignal;
	onReceipt: (receipt: RuntimeTaskLifecycleResult, nextDelay: number) => void;
}): () => void {
	if (handoffSignal?.aborted) return () => {};
	const { operationId, kind } = command;
	const taskId = kind === "create_and_start" ? command.task.taskId : command.taskId;
	const taskCreatedAt = kind === "create_and_start" ? command.task.createdAt : command.taskCreatedAt;
	const controller = new AbortController();
	let delay = PROGRESS_INTERVAL_MS;
	let phase: RuntimeTaskLifecycleOperationPhase | undefined;
	let timer: ReturnType<typeof setTimeout>;
	const deadline = setTimeout(stop, PROGRESS_BUDGET_MS);

	function stop() {
		clearTimeout(timer);
		clearTimeout(deadline);
		controller.abort();
		handoffSignal?.removeEventListener("abort", stop);
	}

	function schedule() {
		timer = setTimeout(async () => {
			const receipt = await getRuntimeTrpcClient(projectId)
				.runtime.getTaskLifecycleOperation.query({ operationId }, { signal: controller.signal })
				.catch(() => null);
			if (controller.signal.aborted) return;
			const operation = receipt?.operation;
			if (
				receipt &&
				operation?.operationId === operationId &&
				operation.projectId === projectId &&
				operation.taskId === taskId &&
				operation.taskCreatedAt === taskCreatedAt &&
				operation.kind === kind
			) {
				if (operation.status !== "pending") {
					onReceipt(receipt, 0);
					stop();
					return;
				}
				delay = phase !== operation.phase ? PROGRESS_INTERVAL_MS : Math.min(delay * 2, PROGRESS_MAX_INTERVAL_MS);
				phase = operation.phase;
				onReceipt(receipt, delay);
			} else {
				delay = Math.min(delay * 2, PROGRESS_MAX_INTERVAL_MS);
			}
			if (!controller.signal.aborted) schedule();
		}, delay);
	}

	handoffSignal?.addEventListener("abort", stop, { once: true });
	schedule();
	return stop;
}

export function useTaskLifecycleOperations({
	currentProjectId,
	projectName,
	flushBoardCommands,
	getAuthoritativeRevision,
	applyLifecycleProjectState,
	refreshProjectState,
}: UseTaskLifecycleOperationsInput): UseTaskLifecycleOperationsResult {
	const { isRuntimeDisconnected } = useProjectNavigationContext();
	const clearTrash = useClearTrashOperation({
		currentProjectId,
		projectName,
		flushBoardCommands,
		getAuthoritativeRevision,
		applyLifecycleProjectState,
	});
	const [pendingTaskLifecycleByScope, setPendingTaskLifecycleByScope] = useState<
		Record<string, ScopedPendingTaskLifecycleOperation>
	>({});
	const inFlightByScopeRef = useRef(
		new Map<
			string,
			{
				intentKey: string;
				promise: Promise<RuntimeTaskLifecycleResult | null>;
			}
		>(),
	);
	const setupToastsRef = useRef(new Set<string>());
	const cancelProgressRef = useRef(new Set<() => void>());
	const isMountedRef = useRef(true);
	const isDisconnectedRef = useRef(isRuntimeDisconnected);
	useLayoutEffect(() => {
		isMountedRef.current = true;
		const cancellations = cancelProgressRef.current;
		return () => {
			isMountedRef.current = false;
			for (const cancel of cancellations) cancel();
			cancellations.clear();
		};
	}, []);
	useLayoutEffect(() => {
		isDisconnectedRef.current = isRuntimeDisconnected;
		if (!isRuntimeDisconnected) return;
		for (const cancel of cancelProgressRef.current) cancel();
		cancelProgressRef.current.clear();
	}, [isRuntimeDisconnected]);

	const pendingTaskLifecycleById = useMemo(() => {
		if (!currentProjectId) {
			return {};
		}
		const activeProjectOperations: Record<string, PendingTaskLifecycleOperation> = {};
		for (const pending of Object.values(pendingTaskLifecycleByScope)) {
			if (pending.projectId === currentProjectId) {
				activeProjectOperations[pending.taskId] = {
					operationId: pending.operationId,
					kind: pending.kind,
					label: pending.label,
				};
			}
		}
		return activeProjectOperations;
	}, [currentProjectId, pendingTaskLifecycleByScope]);

	const executeTaskLifecycle = useCallback<UseTaskLifecycleOperationsResult["executeTaskLifecycle"]>(
		async (draft, options): Promise<RuntimeTaskLifecycleResult | null> => {
			// Only Activity's confirmed soft Trash can target an inactive project. Its state
			// arrives via notifications, never through the displayed board's apply path.
			const background = options?.backgroundTrash;
			if (background && (draft.kind !== "trash" || background.projectId === currentProjectId)) return null;
			const projectId = background?.projectId ?? currentProjectId;
			if (!projectId) {
				notifyError("No project selected.");
				return null;
			}
			const startAtRevision = options?.startAtRevision;
			if (
				startAtRevision &&
				(draft.kind !== "start" || !draft.requireExactRevision || startAtRevision.projectId !== projectId)
			)
				return null;
			const taskId = draft.kind === "create_and_start" ? draft.task.taskId : draft.taskId;
			const taskCreatedAt = draft.kind === "create_and_start" ? draft.task.createdAt : draft.taskCreatedAt;
			const editorTarget = { projectId, tasks: [{ taskId, taskCreatedAt }] };
			const removesScope = draft.kind === "trash" || draft.kind === "delete";
			if (removesScope && !guardFileEditorScopes(editorTarget)) {
				if (!background) await refreshProjectState({ restoreLifecyclePresentation: true });
				return null;
			}
			const scopeKey = createTaskLifecycleScopeKey(projectId, taskId);
			const intentKey = JSON.stringify([
				draft.kind,
				taskCreatedAt,
				startAtRevision?.revision,
				"sessionInstanceId" in draft ? { sessionInstanceId: draft.sessionInstanceId } : {},
				draft.kind === "trash" ? draft.sourceColumnId : null,
			]);
			const existing = inFlightByScopeRef.current.get(scopeKey);
			if (existing) {
				if (existing.intentKey === intentKey) return await existing.promise;
				notifyError("Another action is already running for this task.");
				return null;
			}

			const operationId = createTaskLifecycleOperationId(draft.kind);
			const deleteToastKey = draft.kind === "delete" ? operationId : undefined;
			const errorToastOptions = () =>
				deleteToastKey || setupToastsRef.current.has(operationId) ? { key: operationId } : undefined;
			let activity: StartingActivityObservation | undefined;
			let stopWatching = () => {};
			const finishProgress = (result?: RuntimeTaskLifecycleResult) => {
				stopWatching();
				cancelProgressRef.current.delete(cancelProgress);
				activity?.finish(result);
				activity = undefined;
			};
			const cancelProgress = () => finishProgress();
			const promise = (async (): Promise<RuntimeTaskLifecycleResult | null> => {
				if (deleteToastKey) {
					showAppToast({ message: "Deleting task permanently…", timeout: Infinity }, deleteToastKey);
				}
				setPendingTaskLifecycleByScope((current) => ({
					...current,
					[scopeKey]: {
						operationId,
						kind: draft.kind,
						label: getTaskLifecyclePendingLabel(draft.kind),
						projectId,
						taskId,
					},
				}));
				try {
					const flushed = await flushBoardCommands(projectId);
					if (!flushed.ok) {
						notifyError(flushed.message ?? "Could not save pending board changes.", errorToastOptions());
						return null;
					}
					// Wait (bounded) for the project's first authoritative revision instead
					// of failing instantly if this action races hydration.
					const expectedRevision =
						background?.revision ??
						startAtRevision?.revision ??
						(await waitForAuthoritativeRevision(getAuthoritativeRevision));
					if (startAtRevision && getAuthoritativeRevision() !== expectedRevision) {
						notifyError("The board changed after saving. Review the saved task and use Start to try again.");
						return null;
					}
					if (expectedRevision === null) {
						notifyError("The project is still loading. Try the action again.", errorToastOptions());
						return null;
					}
					const geometry =
						draft.kind === "start" || draft.kind === "restart" || draft.kind === "create_and_start"
							? await resolveTaskStartGeometry({
									taskId,
									viewportWidth: window.innerWidth,
									viewportHeight: window.innerHeight,
								})
							: null;
					if (removesScope && !guardFileEditorScopes(editorTarget)) {
						if (!background) await refreshProjectState({ restoreLifecyclePresentation: true });
						if (deleteToastKey)
							showAppToast(
								{ intent: "warning", message: "Resolve unsaved files before deleting the task." },
								deleteToastKey,
							);
						return null;
					}
					if (startAtRevision && getAuthoritativeRevision() !== expectedRevision) {
						notifyError("The board changed after saving. Review the saved task and use Start to try again.");
						return null;
					}
					const command = {
						...draft,
						...(geometry ?? {}),
						operationId,
						expectedRevision,
					} as RuntimeTaskLifecycleCommand;
					if (isMountedRef.current && !isDisconnectedRef.current) {
						if (command.kind === "create_and_start") activity = observeCreateAndStartActivity(projectId, command);
						stopWatching = watchLifecycleProgress({
							projectId,
							command,
							handoffSignal: activity?.signal,
							onReceipt(receipt, nextDelay) {
								activity?.observe(receipt);
								const { status, phase } = receipt.operation;
								if (activity?.signal.aborted || status !== "pending") return;
								const label = getTaskLifecyclePendingLabel(command.kind, phase);
								setPendingTaskLifecycleByScope((current) => {
									const pending = current[scopeKey];
									if (pending?.operationId !== operationId || pending.label === label) return current;
									return { ...current, [scopeKey]: { ...pending, label } };
								});
								if (phase === "running_setup") {
									setupToastsRef.current.add(operationId);
									showAppToast(
										{ message: "Running worktree setup script…", timeout: Math.max(2500, nextDelay + 500) },
										operationId,
									);
								}
							},
						});
						cancelProgressRef.current.add(cancelProgress);
					}
					const result = await sendLifecycleCommand(projectId, command, stopWatching);
					if (result.ok && removesScope) retireFileEditorScopes(editorTarget);
					if (!background) applyLifecycleProjectState(result.state);
					finishProgress(result);
					if (!result.ok) {
						// Launch admission may have found a different agent version than the UI last saw.
						if (result.operation.outcomeCode === "session_start_failed") invalidateRuntimeConfig();
						notifyError(
							getTaskLifecycleFailureMessage(result.operation.outcomeCode, result.error),
							errorToastOptions(),
						);
					} else if (result.warning) {
						showAppToast(
							{
								intent: "warning",
								icon: "warning-sign",
								message: result.warning,
								timeout: 7000,
							},
							operationId,
						);
					} else if (deleteToastKey) {
						showAppToast({ intent: "success", message: "Task permanently deleted." }, deleteToastKey);
					} else if (setupToastsRef.current.has(operationId)) {
						const message =
							draft.kind === "start" || draft.kind === "create_and_start"
								? "Worktree ready. Agent started."
								: draft.kind === "restore"
									? "Worktree ready. Task restored to Review."
									: "Worktree ready.";
						showAppToast({ intent: "success", message }, operationId);
					}
					return result;
				} catch (error) {
					finishProgress();
					const message = toErrorMessage(error);
					log.warn("task lifecycle request failed without a recoverable outcome", {
						projectId,
						taskId,
						operationId,
						operationKind: draft.kind,
						error: message,
					});
					notifyError(`Could not confirm the task action: ${message}`, errorToastOptions());
					// The server may have accepted the operation even though both the
					// response and status lookup were lost. Replace the optimistic board
					// with a fresh authoritative snapshot instead of leaving a card in a
					// locally invented lifecycle state.
					if (!background) await refreshProjectState({ restoreLifecyclePresentation: true });
					return null;
				} finally {
					setupToastsRef.current.delete(operationId);
					setPendingTaskLifecycleByScope((current) => {
						if (current[scopeKey]?.operationId !== operationId) {
							return current;
						}
						const next = { ...current };
						delete next[scopeKey];
						return next;
					});
				}
			})();
			inFlightByScopeRef.current.set(scopeKey, { intentKey, promise });
			try {
				return await promise;
			} finally {
				if (inFlightByScopeRef.current.get(scopeKey)?.promise === promise) {
					inFlightByScopeRef.current.delete(scopeKey);
				}
			}
		},
		[applyLifecycleProjectState, currentProjectId, flushBoardCommands, getAuthoritativeRevision, refreshProjectState],
	);

	return { clearTrash, executeTaskLifecycle, pendingTaskLifecycleById };
}
