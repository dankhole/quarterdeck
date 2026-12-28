import { isLifecycleManagedBoardCommand, normalizeDiagnosticErrorClass } from "@runtime-contract";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { notifyError, showAppToast } from "@/components/app-toaster";
import { createInitialBoardData } from "@/data/board-data";
import { recordBrowserEvent } from "@/diagnostics";
import { reconcileFileEditorProjectState, retireFileEditorScopes } from "@/hooks/git/file-editor-cache";
import {
	invalidateProjectBoardCache,
	restoreProjectBoard,
	stashProjectBoard,
	updateProjectBoardCache,
} from "@/runtime/project-board-cache";
import { invalidateProjectPreload, setSelectedProjectHydrating } from "@/runtime/project-preload-cache";
import { mergeProjectStateByRevision } from "@/runtime/project-state-ordering";
import { applyProjectBoardCommands, fetchProjectState, ProjectStateConflictError } from "@/runtime/project-state-query";
import type { RuntimeStateStreamStore } from "@/runtime/runtime-state-stream-store";
import type {
	RuntimeGitRepositoryInfo,
	RuntimeProjectBoardCommand,
	RuntimeProjectStateResponse,
} from "@/runtime/types";
import type { ProjectStateRecovery } from "@/runtime/use-runtime-state-stream";
import { resetProjectMetadataStore, setProjectPath as setStoreProjectPath } from "@/stores/project-metadata-store";
import type { BoardData } from "@/types";
import { createRandomId } from "@/utils/random-id";
import { toErrorMessage } from "@/utils/to-error-message";
import {
	applyPendingProjectBoardCommands,
	deriveProjectBoardCommands,
	matchesTaskPromptEdit,
	prepareTaskPromptEdit,
	type TaskPromptEdit,
} from "./project-board-command-sync";
import {
	applyAuthoritativeProjectState,
	type CachedProjectBoardRestore,
	type ProjectBoardSessionsState,
	type ProjectVersion,
} from "./project-sync";

export interface FlushProjectBoardCommandsResult {
	ok: boolean;
	message?: string;
}

/**
 * Bounded backoff for retrying a project snapshot that failed to hydrate
 * (the runtime published `projectState: null`, or a `getState` refetch
 * failed). Keep retrying — capped at this delay — until the project
 * hydrates or the user navigates away; a transient upstream git/availability
 * failure (see docs/conventions/runtime-state.md) must not strand the
 * browser in a permanent loading state.
 */
const PROJECT_HYDRATION_RETRY_INITIAL_DELAY_MS = 1_000;
const PROJECT_HYDRATION_RETRY_MAX_DELAY_MS = 10_000;
/**
 * After this many retry attempts (delays 1s, 2s, 4s, 8s — ~15s elapsed), stop
 * reporting this project as "hydrating" for hover-preload gating purposes.
 * Retries keep running at the capped interval in the background regardless;
 * this only bounds how long a stuck project can suppress its own hover
 * preload (other projects' hover preload is never gated by this at all).
 */
const PROJECT_HYDRATION_PRELOAD_GATE_MAX_ATTEMPTS = 4;

type SettleBoardCommand = (acceptedState: RuntimeProjectStateResponse | null) => void;

interface PendingProjectBoardCommandBatch {
	commandId: string;
	commands: RuntimeProjectBoardCommand[];
	settle?: SettleBoardCommand;
}

export type SubmitTaskPromptEdit = (edit: TaskPromptEdit & { projectId: string }) => Promise<number | null>;

interface ProjectBoardCommandQueue {
	revision: number;
	pending: PendingProjectBoardCommandBatch[];
	running: boolean;
	recovering: boolean;
	waiters: Array<(result: FlushProjectBoardCommandsResult) => void>;
}

async function sendProjectBoardCommandBatch(
	projectId: string,
	revision: number,
	batch: PendingProjectBoardCommandBatch,
) {
	try {
		return await applyProjectBoardCommands(projectId, {
			commandId: batch.commandId,
			expectedRevision: revision,
			commands: batch.commands,
		});
	} catch (error) {
		if (error instanceof ProjectStateConflictError) {
			throw error;
		}
		// A lost response is ambiguous: the runtime may already have committed
		// the command. Retry the identical ID and revision once so the durable
		// receipt can turn that case into a safe replay. A genuinely competing
		// write still returns a revision conflict.
		return await applyProjectBoardCommands(projectId, {
			commandId: batch.commandId,
			expectedRevision: revision,
			commands: batch.commands,
		});
	}
}

function cacheAuthoritativeProjectState(projectId: string, state: RuntimeProjectStateResponse): void {
	updateProjectBoardCache(projectId, {
		board: state.board,
		sessions: state.sessions,
		authoritativeRevision: state.revision,
		projectPath: state.repoPath,
		projectGit: state.git,
		metadataRevision: state.metadataRevision,
		availability: state.availability,
	});
}

interface ProjectRefreshOptions {
	restoreLifecyclePresentation?: boolean;
	suppressErrorToast?: boolean;
}

type ProjectRefreshResult =
	| { status: "applied" | "submitted" | "superseded" }
	| { status: "failed"; projectId: string; requestId: number };

interface UseProjectSyncInput extends ProjectStateRecovery {
	currentProjectId: string | null;
	streamedProjectState: RuntimeProjectStateResponse | null;
	hasLiveProjectState?: boolean;
	destinationRefresh?: RuntimeStateStreamStore["destinationRefresh"];
	isRuntimeReady?: boolean;
	hasNoProjects: boolean;
	hasReceivedSnapshot: boolean;
	isDocumentVisible: boolean;
	projectBoardSessionsRef: MutableRefObject<ProjectBoardSessionsState>;
	setProjectBoardSessions: Dispatch<SetStateAction<ProjectBoardSessionsState>>;
}

interface UseProjectSyncResult {
	boardProjectId: string | null;
	appliedLiveProjectState: RuntimeProjectStateResponse | null;
	authoritativeBoardProjectId: string | null;
	projectPath: string | null;
	projectGit: RuntimeGitRepositoryInfo | null;
	isProjectMetadataPending: boolean;
	isServedFromBoardCache: boolean;
	refreshProjectState: (options?: ProjectRefreshOptions) => Promise<void>;
	resetProjectSyncState: (targetProjectId?: string | null) => void;
	setBoard: Dispatch<SetStateAction<BoardData>>;
	submitTaskPromptEdit: SubmitTaskPromptEdit;
	presentLifecycleBoard: Dispatch<SetStateAction<BoardData>>;
	flushBoardCommands: (projectId?: string) => Promise<FlushProjectBoardCommandsResult>;
	getAuthoritativeRevision: () => number | null;
	applyLifecycleProjectState: (state: RuntimeProjectStateResponse) => void;
}

type ProjectStateApplySource = "live" | "preload" | "preserve";

export function useProjectSync({
	currentProjectId,
	streamedProjectState,
	recoverProjectState,
	hasLiveProjectState = true,
	destinationRefresh,
	isRuntimeReady = true,
	hasNoProjects,
	hasReceivedSnapshot,
	isDocumentVisible,
	projectBoardSessionsRef,
	setProjectBoardSessions,
}: UseProjectSyncInput): UseProjectSyncResult {
	const [boardProjectId, setBoardProjectId] = useState<string | null>(null);
	const [authoritativeBoardProjectId, setAuthoritativeBoardProjectId] = useState<string | null>(null);
	const [projectPath, setProjectPath] = useState<string | null>(null);
	const [projectGit, setProjectGit] = useState<RuntimeGitRepositoryInfo | null>(null);
	const [appliedProjectId, setAppliedProjectId] = useState<string | null>(null);
	const [, setIsProjectStateRefreshing] = useState(false);
	const [isServedFromBoardCache, setIsServedFromBoardCache] = useState(false);
	const authoritativeProjectVersionRef = useRef<ProjectVersion>({
		projectId: null,
		revision: null,
	});
	const cachedBoardRestoreRef = useRef<CachedProjectBoardRestore | null>(null);
	const preloadedProjectStateRef = useRef<RuntimeProjectStateResponse | null>(null);
	const syncTargetProjectIdRef = useRef<string | null>(currentProjectId);
	const initialProjectSelectionPendingRef = useRef(currentProjectId === null);
	const projectRefreshRequestIdRef = useRef(0);
	// A conflict proves the restored board is behind, even if live progress
	// keeps arriving on that same revision. This floor belongs to this visit.
	const conflictRevisionFloorRef = useRef(0);
	const warnedProjectIdsRef = useRef<Set<string>>(new Set());
	const commandQueuesRef = useRef(new Map<string, ProjectBoardCommandQueue>());
	const lastAuthoritativeProjectStateRef = useRef<{
		projectId: string;
		state: RuntimeProjectStateResponse;
	} | null>(null);
	const previousLocationRef = useRef<{ projectId: string; path: string; unavailable: boolean } | null>(null);
	const applyProjectStateRef = useRef<(state: RuntimeProjectStateResponse) => void>(() => {});
	const refreshProjectStateRef = useRef<() => Promise<ProjectRefreshResult>>(async () => ({ status: "superseded" }));
	// Snapshot-generation / visibility / project-switch transition tracking for
	// the refetch-trigger effect below (never retrigger on a plain streamed delta).
	const refreshTriggerSignalRef = useRef<{
		hasReceivedSnapshot: boolean;
		isDocumentVisible: boolean;
		currentProjectId: string | null;
	}>({ hasReceivedSnapshot: false, isDocumentVisible: false, currentProjectId: null });
	// Bounded-backoff hydration-retry bookkeeping, fenced by project identity.
	const hydrationRetryAttemptRef = useRef(0);
	const hydrationRetrySeriesProjectIdRef = useRef<string | null>(null);
	const hydrationRetryErrorNotifiedRef = useRef(false);

	const isProjectMetadataPending = currentProjectId !== null && appliedProjectId !== currentProjectId;

	const pumpProjectBoardCommandQueue = useCallback((projectId: string) => {
		const queue = commandQueuesRef.current.get(projectId);
		if (!queue || queue.running) {
			return;
		}
		queue.running = true;
		void (async () => {
			let failure: FlushProjectBoardCommandsResult | null = null;
			while (queue.pending.length > 0) {
				const batch = queue.pending[0];
				if (!batch) {
					break;
				}
				try {
					const expectedRevision = queue.revision;
					const result = await sendProjectBoardCommandBatch(projectId, expectedRevision, batch);
					queue.pending.shift();
					queue.revision = result.state.revision;
					// A command can finish after the user switches projects. Keep the
					// inactive project's cache authoritative too; otherwise a later
					// switch could revive the pre-command board until the stream catches up.
					cacheAuthoritativeProjectState(projectId, result.state);
					if (syncTargetProjectIdRef.current === projectId) {
						const currentRevision = authoritativeProjectVersionRef.current.revision;
						if (currentRevision === null || currentRevision <= result.state.revision) {
							authoritativeProjectVersionRef.current = { projectId, revision: null };
						}
						applyProjectStateRef.current(result.state);
					}
					// Every first acceptance (even a no-op) consumes exactly one revision.
					// A replay may return a newer board; it does not certify that the
					// exact accepted edit is still current at that newer revision.
					batch.settle?.(result.state.revision === expectedRevision + 1 ? result.state : null);
				} catch (error) {
					const message = toErrorMessage(error);
					queue.recovering = true;
					batch.settle?.(null);
					for (const rejected of queue.pending.splice(0)) {
						if (rejected !== batch) rejected.settle?.(null);
					}
					failure = { ok: false, message };
					if (syncTargetProjectIdRef.current === projectId) {
						authoritativeProjectVersionRef.current = { projectId, revision: null };
						const lastAuthoritative = lastAuthoritativeProjectStateRef.current;
						if (lastAuthoritative?.projectId === projectId) {
							applyProjectStateRef.current(lastAuthoritative.state);
						}
						if (error instanceof ProjectStateConflictError) {
							conflictRevisionFloorRef.current = Math.max(
								conflictRevisionFloorRef.current,
								error.currentRevision,
							);
							if ((lastAuthoritative?.state.revision ?? 0) < conflictRevisionFloorRef.current) {
								authoritativeProjectVersionRef.current = { projectId, revision: null };
								setAuthoritativeBoardProjectId(null);
							}
						}
						showAppToast(
							{
								intent: "warning",
								icon: "warning-sign",
								message:
									error instanceof ProjectStateConflictError
										? "Project changed elsewhere. Syncing the latest board; retry the last edit if needed."
										: `Could not save the board change: ${message}`,
								timeout: 6000,
							},
							"project-board-command-failed",
						);
						const restoredVersion = authoritativeProjectVersionRef.current;
						const refresh = await refreshProjectStateRef.current();
						// A known conflict is already gated by its revision. Only an
						// ambiguous failure can revoke its own unchanged rollback here.
						if (
							!(error instanceof ProjectStateConflictError) &&
							refresh.status === "failed" &&
							refresh.projectId === projectId &&
							refresh.requestId === projectRefreshRequestIdRef.current &&
							syncTargetProjectIdRef.current === projectId &&
							authoritativeProjectVersionRef.current === restoredVersion
						) {
							authoritativeProjectVersionRef.current = { projectId, revision: null };
							setAuthoritativeBoardProjectId(null);
						}
					}
					break;
				}
			}
			queue.running = false;
			queue.recovering = false;
			const waiters = queue.waiters.splice(0);
			for (const resolveWaiter of waiters) {
				resolveWaiter(failure ?? { ok: true });
			}
		})();
	}, []);

	const applyProjectState = useCallback(
		(nextProjectState: RuntimeProjectStateResponse | null, source: ProjectStateApplySource = "preserve") => {
			if (!nextProjectState) {
				recordBrowserEvent(
					"browser.project_hydration_cleared",
					{},
					{ projectId: currentProjectId ?? undefined },
					{ essential: true },
				);
				projectRefreshRequestIdRef.current += 1;
				conflictRevisionFloorRef.current = 0;
				syncTargetProjectIdRef.current = null;
				cachedBoardRestoreRef.current = null;
				preloadedProjectStateRef.current = null;
				setBoardProjectId(null);
				setProjectPath(null);
				setStoreProjectPath(currentProjectId, null);
				setProjectGit(null);
				setAppliedProjectId(null);
				setAuthoritativeBoardProjectId(null);
				setProjectBoardSessions({
					board: createInitialBoardData(),
					sessions: {},
				});
				setIsServedFromBoardCache(false);
				authoritativeProjectVersionRef.current = {
					projectId: null,
					revision: null,
				};
				lastAuthoritativeProjectStateRef.current = null;
				previousLocationRef.current = null;
				return false;
			}
			if (!isRuntimeReady || currentProjectId !== syncTargetProjectIdRef.current) return false;
			if (nextProjectState.revision < conflictRevisionFloorRef.current) return false;
			const cached = cachedBoardRestoreRef.current;
			const preview = preloadedProjectStateRef.current;
			const lastAuthoritative = lastAuthoritativeProjectStateRef.current;
			const previousProjectState =
				lastAuthoritative?.projectId === currentProjectId ? lastAuthoritative.state : null;
			const isPreview = source === "preload";
			// A preview can fill an empty view, but neither replace a live board nor
			// confirm a newer presentation. It is not an input to authoritative ordering.
			if (isPreview && previousProjectState) return false;
			if (nextProjectState.revision < Math.max(cached?.authoritativeRevision ?? 0, preview?.revision ?? 0)) {
				return false;
			}
			const incomingBoardIsCurrent = nextProjectState.revision >= (previousProjectState?.revision ?? 0);
			if (!incomingBoardIsCurrent && authoritativeProjectVersionRef.current.revision === null) return false;
			nextProjectState = mergeProjectStateByRevision(isPreview ? preview : previousProjectState, nextProjectState);
			const previousLocation = previousLocationRef.current;
			const unavailable = nextProjectState.availability?.status === "unavailable";
			if (currentProjectId && !isPreview) {
				if (previousLocation?.projectId === currentProjectId) {
					const pathChanged = previousLocation.path !== nextProjectState.repoPath;
					const availabilityChanged = previousLocation.unavailable !== unavailable;
					if (pathChanged || availabilityChanged) {
						retireFileEditorScopes({ projectId: currentProjectId });
						invalidateProjectPreload(currentProjectId);
						resetProjectMetadataStore(currentProjectId);
					}
					// The board cache is project-owned presentation reused for unavailable projects; only a path change stales its path/git fields.
					if (pathChanged) {
						invalidateProjectBoardCache(currentProjectId);
					}
				}
				previousLocationRef.current = { projectId: currentProjectId, path: nextProjectState.repoPath, unavailable };
			}
			setProjectPath(nextProjectState.repoPath);
			setStoreProjectPath(currentProjectId, nextProjectState.repoPath);
			setProjectGit(nextProjectState.git);
			if (!isPreview && currentProjectId && !warnedProjectIdsRef.current.has(currentProjectId)) {
				const sessionsWarning = nextProjectState.warnings?.find(
					(warning) => warning.kind === "sessions_corruption",
				);
				if (sessionsWarning) {
					warnedProjectIdsRef.current.add(currentProjectId);
					const plural = sessionsWarning.droppedCount === 1 ? "entry" : "entries";
					showAppToast({
						intent: "warning",
						icon: "warning-sign",
						message: `Skipped ${sessionsWarning.droppedCount} invalid session ${plural}. See server log for details.`,
						timeout: 10000,
					});
				}
			}
			// Authoritative project state enters the browser through exactly one
			// atomic apply seam. Do not split session reconciliation, board
			// projection, hydration policy, or cache/revision updates back into
			// separate snapshots here.
			// Even at the same revision, the first authoritative board must replace
			// the presentation. This also holds if the socket reconnected meanwhile.
			const appliedLiveBoard = source === "live" && incomingBoardIsCurrent;
			const applyResult = applyAuthoritativeProjectState({
				currentState: projectBoardSessionsRef.current,
				currentVersion: authoritativeProjectVersionRef.current,
				currentProjectId,
				incomingProjectState: nextProjectState,
				cachedRestore: isPreview ? cached : null,
			});
			if (!applyResult) {
				recordBrowserEvent(
					"browser.project_hydration_ignored",
					{ incomingRevision: nextProjectState.revision },
					{ projectId: currentProjectId ?? undefined },
				);
				return false;
			}
			if (currentProjectId && !isPreview) reconcileFileEditorProjectState(currentProjectId, nextProjectState);
			const queue = currentProjectId ? commandQueuesRef.current.get(currentProjectId) : undefined;
			const optimisticBoard = queue?.pending.length
				? applyPendingProjectBoardCommands(
						applyResult.nextState.board,
						queue.pending.map((batch) => batch.commands),
					)
				: applyResult.nextState.board;
			recordBrowserEvent(
				"browser.project_hydration_applied",
				{
					incomingRevision: nextProjectState.revision,
					boardAction: applyResult.boardAction,
					hasOptimisticOverlay: Boolean(queue?.pending.length),
					servedFromCache: cachedBoardRestoreRef.current !== null,
				},
				{ projectId: currentProjectId ?? undefined },
				{ essential: true },
			);
			setProjectBoardSessions({
				...applyResult.nextState,
				board: optimisticBoard,
			});
			setBoardProjectId(currentProjectId);
			setAppliedProjectId(currentProjectId);
			setIsServedFromBoardCache(false);
			if (isPreview) {
				preloadedProjectStateRef.current = nextProjectState;
				authoritativeProjectVersionRef.current = { projectId: currentProjectId, revision: null };
				return false;
			}
			if (appliedLiveBoard) setAuthoritativeBoardProjectId(currentProjectId);
			if (queue && (!queue.running || queue.recovering) && queue.pending.length === 0) {
				queue.revision = nextProjectState.revision;
			}
			authoritativeProjectVersionRef.current = {
				projectId: currentProjectId,
				revision: nextProjectState.revision,
			};
			if (currentProjectId) {
				lastAuthoritativeProjectStateRef.current = {
					projectId: currentProjectId,
					state: {
						...nextProjectState,
						board: applyResult.authoritativeBoard,
						sessions: applyResult.nextState.sessions,
					},
				};
			}
			syncTargetProjectIdRef.current = currentProjectId;
			cachedBoardRestoreRef.current = null;
			preloadedProjectStateRef.current = null;
			if (currentProjectId) {
				updateProjectBoardCache(currentProjectId, {
					board: applyResult.boardForCache,
					sessions: applyResult.nextState.sessions,
					authoritativeRevision: nextProjectState.revision,
					projectPath: nextProjectState.repoPath,
					projectGit: nextProjectState.git,
					metadataRevision: nextProjectState.metadataRevision,
					availability: nextProjectState.availability,
				});
			}
			return appliedLiveBoard;
		},
		[currentProjectId, isRuntimeReady, setProjectBoardSessions],
	);
	applyProjectStateRef.current = (state) => applyProjectState(state);

	const applyLifecycleProjectState = useCallback(
		(state: RuntimeProjectStateResponse, source: ProjectStateApplySource = "preserve"): boolean => {
			if (!isRuntimeReady || !currentProjectId || syncTargetProjectIdRef.current !== currentProjectId) {
				return false;
			}
			const currentVersion = authoritativeProjectVersionRef.current;
			// A lifecycle response must remove its optimistic presentation even when
			// the stream already advertised the same revision. Re-enter the one
			// authoritative apply seam with exact hydration enabled.
			if (currentVersion.revision === null || state.revision >= currentVersion.revision) {
				authoritativeProjectVersionRef.current = { projectId: currentProjectId, revision: null };
			}
			return applyProjectState(state, source);
		},
		[applyProjectState, currentProjectId, isRuntimeReady],
	);

	// Capture the committed stream baseline at read time without restarting
	// hydration timers or replacing public callbacks on every progress delta.
	const streamReadRef = useRef({ baseline: streamedProjectState, recoverProjectState });
	useLayoutEffect(() => {
		streamReadRef.current = { baseline: hasLiveProjectState ? streamedProjectState : null, recoverProjectState };
	}, [hasLiveProjectState, streamedProjectState, recoverProjectState]);
	const requestProjectRefresh = useCallback(
		async (options?: ProjectRefreshOptions): Promise<ProjectRefreshResult> => {
			if (!isRuntimeReady || !currentProjectId || syncTargetProjectIdRef.current !== currentProjectId) {
				return { status: "superseded" };
			}
			const requestId = ++projectRefreshRequestIdRef.current;
			const requestedProjectId = currentProjectId;
			const previous = lastAuthoritativeProjectStateRef.current;
			const { baseline, recoverProjectState: recover } = streamReadRef.current;
			const needsRecovery =
				!baseline ||
				authoritativeProjectVersionRef.current.revision === null ||
				commandQueuesRef.current.get(requestedProjectId)?.recovering;
			const minimumRevision = Math.max(
				conflictRevisionFloorRef.current,
				previous?.state.revision ?? 0,
				cachedBoardRestoreRef.current?.authoritativeRevision ?? 0,
				preloadedProjectStateRef.current?.revision ?? 0,
			);
			const isCurrent = () =>
				projectRefreshRequestIdRef.current === requestId && syncTargetProjectIdRef.current === requestedProjectId;
			setIsProjectStateRefreshing(true);
			try {
				let refreshed = await fetchProjectState(requestedProjectId);
				if (!isCurrent()) return { status: "superseded" };
				if (needsRecovery) {
					// Let the stream order the read against racing snapshots and deltas.
					// Only the normal stream apply effect may hydrate this recovery.
					recover(requestedProjectId, refreshed, minimumRevision, baseline);
					return { status: "submitted" };
				}
				const latest = lastAuthoritativeProjectStateRef.current;
				if (latest && latest !== previous && refreshed.revision <= latest.state.revision) {
					// Session membership and progress can change without a board write.
					refreshed = { ...refreshed, sessions: latest.state.sessions };
				}
				const applied = options?.restoreLifecyclePresentation
					? applyLifecycleProjectState(refreshed, "live")
					: applyProjectState(refreshed, "live");
				return applied ? { status: "applied" } : { status: "failed", projectId: requestedProjectId, requestId };
			} catch (error) {
				if (!isCurrent()) return { status: "superseded" };
				const message = toErrorMessage(error);
				recordBrowserEvent(
					"browser.project_refresh_failed",
					{ errorClass: error instanceof Error ? normalizeDiagnosticErrorClass(error.name) : "UnknownError" },
					{ projectId: requestedProjectId },
					{ level: "warn", essential: true },
				);
				if (!options?.suppressErrorToast) {
					notifyError(message);
				}
				return { status: "failed", projectId: requestedProjectId, requestId };
			} finally {
				if (projectRefreshRequestIdRef.current === requestId) {
					setIsProjectStateRefreshing(false);
				}
			}
		},
		[applyLifecycleProjectState, applyProjectState, currentProjectId, isRuntimeReady],
	);
	refreshProjectStateRef.current = requestProjectRefresh;
	const refreshProjectState = useCallback(
		async (options?: ProjectRefreshOptions) => {
			await requestProjectRefresh(options);
		},
		[requestProjectRefresh],
	);

	const enqueueBoardCommands = useCallback(
		(projectId: string, revision: number, commands: RuntimeProjectBoardCommand[], settle?: SettleBoardCommand) => {
			let queue = commandQueuesRef.current.get(projectId);
			if (!queue) {
				queue = { revision, pending: [], running: false, recovering: false, waiters: [] };
				commandQueuesRef.current.set(projectId, queue);
			}
			queue.pending.push({ commandId: createRandomId("browser"), commands, settle });
			pumpProjectBoardCommandQueue(projectId);
		},
		[pumpProjectBoardCommandQueue],
	);

	const setBoard = useCallback<Dispatch<SetStateAction<BoardData>>>(
		(nextBoardAction) => {
			const projectId = currentProjectId;
			const version = authoritativeProjectVersionRef.current;
			if (lastAuthoritativeProjectStateRef.current?.state.availability?.status === "unavailable") return;
			if (!isRuntimeReady || !projectId || version.projectId !== projectId) {
				return;
			}
			if (version.revision === null || commandQueuesRef.current.get(projectId)?.recovering) {
				// The board shown right now is a read-only cached/preloaded view while
				// this project (re)hydrates. Tell the user instead of silently
				// discarding their edit (e.g. a drag-and-drop move).
				showAppToast(
					{ message: "Still syncing with the project. Try that again in a moment.", timeout: 3000 },
					"project-board-not-ready",
				);
				return;
			}
			const currentState = projectBoardSessionsRef.current;
			const nextBoard =
				typeof nextBoardAction === "function" ? nextBoardAction(currentState.board) : nextBoardAction;
			if (nextBoard === currentState.board) {
				return;
			}
			let commands: RuntimeProjectBoardCommand[];
			try {
				commands = deriveProjectBoardCommands(currentState.board, nextBoard);
			} catch (error) {
				showAppToast({ intent: "danger", message: `Could not prepare board change: ${toErrorMessage(error)}` });
				return;
			}
			if (commands.length === 0) {
				return;
			}
			const ordinaryCommands = commands.filter((command) => !isLifecycleManagedBoardCommand(command));
			const lifecycleCommandCount = commands.length - ordinaryCommands.length;
			if (lifecycleCommandCount > 0) {
				recordBrowserEvent(
					"browser.lifecycle_board_command_rejected",
					{ commandCount: lifecycleCommandCount },
					{ projectId },
					{ level: "warn", essential: true },
				);
				showAppToast({
					intent: "danger",
					message: "Task state changes must use an explicit task action.",
				});
				return;
			}
			setProjectBoardSessions({ ...currentState, board: nextBoard });
			enqueueBoardCommands(projectId, version.revision, ordinaryCommands);
		},
		[currentProjectId, enqueueBoardCommands, isRuntimeReady, projectBoardSessionsRef, setProjectBoardSessions],
	);

	const submitTaskPromptEdit = useCallback<SubmitTaskPromptEdit>(
		async ({ projectId, ...edit }) => {
			const version = authoritativeProjectVersionRef.current;
			const authoritative = lastAuthoritativeProjectStateRef.current;
			if (
				!isRuntimeReady ||
				projectId !== currentProjectId ||
				projectId !== syncTargetProjectIdRef.current ||
				version.projectId !== projectId
			) {
				return null;
			}
			if (authoritative?.state.availability?.status === "unavailable") return null;
			if (version.revision === null || commandQueuesRef.current.get(projectId)?.recovering) {
				showAppToast(
					{ message: "Still syncing with the project. Try that again in a moment.", timeout: 3000 },
					"project-board-not-ready",
				);
				return null;
			}
			const currentState = projectBoardSessionsRef.current;
			const command = prepareTaskPromptEdit(currentState.board, edit);
			if (!command) return null;
			const commands = [command];
			const revision = version.revision;
			const board = applyPendingProjectBoardCommands(currentState.board, [commands]);
			setProjectBoardSessions({ ...currentState, board });
			const accepted = await new Promise<RuntimeProjectStateResponse | null>((settle) => {
				enqueueBoardCommands(projectId, revision, commands, settle);
			});
			return accepted && matchesTaskPromptEdit(accepted.board, edit) ? accepted.revision : null;
		},
		[currentProjectId, enqueueBoardCommands, isRuntimeReady, projectBoardSessionsRef, setProjectBoardSessions],
	);

	const presentLifecycleBoard = useCallback<Dispatch<SetStateAction<BoardData>>>(
		(nextBoardAction) => {
			const projectId = currentProjectId;
			const version = authoritativeProjectVersionRef.current;
			if (lastAuthoritativeProjectStateRef.current?.state.availability?.status === "unavailable") return;
			if (!isRuntimeReady || !projectId || version.projectId !== projectId) {
				return;
			}
			if (version.revision === null) {
				// Same read-only-while-hydrating rule as setBoard: tell the user
				// rather than silently discarding the optimistic lifecycle move.
				showAppToast(
					{ message: "Still syncing with the project. Try that again in a moment.", timeout: 3000 },
					"project-board-not-ready",
				);
				return;
			}
			const currentState = projectBoardSessionsRef.current;
			const nextBoard =
				typeof nextBoardAction === "function" ? nextBoardAction(currentState.board) : nextBoardAction;
			if (nextBoard === currentState.board) {
				return;
			}
			// Lifecycle persistence belongs exclusively to ProjectTaskLifecycleService.
			// This update is only an optimistic browser presentation and is always
			// replaced by the authoritative lifecycle response or runtime stream.
			setProjectBoardSessions({ ...currentState, board: nextBoard });
		},
		[currentProjectId, isRuntimeReady, projectBoardSessionsRef, setProjectBoardSessions],
	);

	const flushBoardCommands = useCallback(
		async (projectId = currentProjectId): Promise<FlushProjectBoardCommandsResult> => {
			if (!projectId) {
				return { ok: false, message: "No project selected." };
			}
			const queue = commandQueuesRef.current.get(projectId);
			if (!queue || (!queue.running && queue.pending.length === 0)) {
				return { ok: true };
			}
			return await new Promise<FlushProjectBoardCommandsResult>((resolve) => {
				queue.waiters.push(resolve);
				pumpProjectBoardCommandQueue(projectId);
			});
		},
		[currentProjectId, pumpProjectBoardCommandQueue],
	);

	const getAuthoritativeRevision = useCallback((): number | null => {
		const version = authoritativeProjectVersionRef.current;
		return isRuntimeReady && version.projectId === currentProjectId ? version.revision : null;
	}, [currentProjectId, isRuntimeReady]);

	const resetProjectSyncState = useCallback(
		(targetProjectId?: string | null) => {
			initialProjectSelectionPendingRef.current = false;
			const prevProjectId = authoritativeProjectVersionRef.current.projectId;
			const prevRevision = authoritativeProjectVersionRef.current.revision;
			// Recovery has already rejected every pending command. A new visit need
			// not wait for the obsolete read; its old flush waiters still settle.
			if (prevProjectId && commandQueuesRef.current.get(prevProjectId)?.recovering) {
				commandQueuesRef.current.delete(prevProjectId);
			}
			if (prevProjectId && prevRevision != null) {
				const lastAuthoritative = lastAuthoritativeProjectStateRef.current;
				const stateForCache =
					lastAuthoritative?.projectId === prevProjectId && lastAuthoritative.state.revision === prevRevision
						? lastAuthoritative.state
						: null;
				stashProjectBoard(prevProjectId, {
					// Never label an optimistic overlay as an authoritative cache entry.
					// Pending commands continue in the per-project queue after a switch
					// and replace this cache with their committed result.
					board: stateForCache?.board ?? projectBoardSessionsRef.current.board,
					sessions: stateForCache?.sessions ?? projectBoardSessionsRef.current.sessions,
					authoritativeRevision: prevRevision,
					projectPath: stateForCache?.repoPath ?? projectPath,
					projectGit: stateForCache?.git ?? projectGit,
					metadataRevision: stateForCache?.metadataRevision,
					availability: stateForCache?.availability,
				});
			}

			const restoreId = targetProjectId ?? currentProjectId;
			conflictRevisionFloorRef.current = 0;
			syncTargetProjectIdRef.current = restoreId;
			authoritativeProjectVersionRef.current = {
				projectId: restoreId,
				revision: null,
			};
			cachedBoardRestoreRef.current = null;
			preloadedProjectStateRef.current = null;
			lastAuthoritativeProjectStateRef.current = null;
			previousLocationRef.current = null;
			projectRefreshRequestIdRef.current += 1;
			setIsProjectStateRefreshing(false);
			setAppliedProjectId(null);
			setAuthoritativeBoardProjectId(null);

			const cached = restoreId ? restoreProjectBoard(restoreId) : null;
			if (cached && restoreId) {
				setProjectBoardSessions({
					board: cached.board,
					sessions: cached.sessions,
				});
				setBoardProjectId(restoreId);
				setProjectPath(cached.projectPath);
				setStoreProjectPath(restoreId, cached.projectPath);
				setProjectGit(cached.projectGit);
				if (cached.projectPath)
					previousLocationRef.current = {
						projectId: restoreId,
						path: cached.projectPath,
						unavailable: cached.availability?.status === "unavailable",
					};
				cachedBoardRestoreRef.current = {
					projectId: restoreId,
					authoritativeRevision: cached.authoritativeRevision,
				};
				setIsServedFromBoardCache(true);
			} else {
				setProjectBoardSessions({
					board: createInitialBoardData(),
					sessions: {},
				});
				setBoardProjectId(null);
				setProjectPath(null);
				setStoreProjectPath(restoreId, null);
				setProjectGit(null);
				setIsServedFromBoardCache(false);
			}
		},
		[currentProjectId, setProjectBoardSessions, projectGit, projectPath],
	);

	useEffect(() => {
		if (hasNoProjects) {
			applyProjectState(null);
			return;
		}
		if (!isRuntimeReady) {
			// Reconnect must confirm this project again, including when its first
			// snapshot lacks a board. In-flight reads belong to the old connection.
			projectRefreshRequestIdRef.current += 1;
			const { projectId } = authoritativeProjectVersionRef.current;
			authoritativeProjectVersionRef.current = { projectId, revision: null };
			setIsProjectStateRefreshing(false);
			setAuthoritativeBoardProjectId(null);
			return;
		}
		// The first snapshot can select a project even when its board read failed.
		// Adopt the target before getState retries so their results pass the project fence.
		if (
			initialProjectSelectionPendingRef.current &&
			hasReceivedSnapshot &&
			currentProjectId !== null &&
			syncTargetProjectIdRef.current === null &&
			authoritativeProjectVersionRef.current.projectId === null &&
			authoritativeProjectVersionRef.current.revision === null
		) {
			initialProjectSelectionPendingRef.current = false;
			syncTargetProjectIdRef.current = currentProjectId;
		}
		if (streamedProjectState) applyProjectState(streamedProjectState, hasLiveProjectState ? "live" : "preload");
	}, [
		applyProjectState,
		currentProjectId,
		hasLiveProjectState,
		hasNoProjects,
		hasReceivedSnapshot,
		isRuntimeReady,
		streamedProjectState,
	]);

	// Refetch getState only on a real trigger — a new stream snapshot
	// generation, visibility regain, or an explicit project switch — never on
	// every streamed project-state object change. The apply effect above
	// already consumes those deltas directly; re-fetching on each one doubled
	// the browser's board/session traffic for no benefit.
	useEffect(() => {
		const previous = refreshTriggerSignalRef.current;
		const admittedSnapshot = isRuntimeReady && hasReceivedSnapshot;
		const snapshotGenerationChanged = admittedSnapshot && !previous.hasReceivedSnapshot;
		const visibilityRegained = isDocumentVisible && !previous.isDocumentVisible;
		const projectSwitched = currentProjectId !== previous.currentProjectId;
		refreshTriggerSignalRef.current = { hasReceivedSnapshot: admittedSnapshot, isDocumentVisible, currentProjectId };
		if (snapshotGenerationChanged) {
			// A fresh connection/generation starts its own one-shot retry-failure notice.
			hydrationRetryErrorNotifiedRef.current = false;
		}
		if (!admittedSnapshot || !isDocumentVisible || !streamedProjectState) return;
		// Task destinations already started this generation's getState in
		// parallel with the stream. Neither a preload nor the eventual snapshot
		// needs a second read. A later visibility regain still refreshes normally.
		const initialRefresh = snapshotGenerationChanged || projectSwitched;
		if (destinationRefresh === "pending" || (destinationRefresh && initialRefresh)) return;
		if (initialRefresh || visibilityRegained) void refreshProjectState();
	}, [
		currentProjectId,
		destinationRefresh,
		hasReceivedSnapshot,
		isDocumentVisible,
		isRuntimeReady,
		refreshProjectState,
		streamedProjectState,
	]);

	// Snapshot failure recovery: the runtime can publish `projectState: null`
	// (or keep the browser waiting) after a transient upstream failure. Retry
	// `getState` with bounded backoff until this exact project hydrates,
	// instead of leaving the browser stuck on its cached/preloaded board (or
	// no board at all) forever. Fenced by project identity; refreshProjectState's
	// own request-id fencing discards a response that arrives after a switch.
	// Failures are retried silently except for a single one-shot notice per
	// fenced retry series (cleared on success or on a project/generation switch)
	// so a flaky connection does not spam repeated error toasts.
	// A hover preload also sets hasReceivedSnapshot. Coalesce with the
	// destination read only while that preview is present: a real null
	// snapshot must still start recovery even if the HTTP read hangs.
	const waitingOnPreview = destinationRefresh === "pending" && streamedProjectState !== null;
	useEffect(() => {
		const needsHydration =
			isRuntimeReady &&
			!waitingOnPreview &&
			hasReceivedSnapshot &&
			isDocumentVisible &&
			currentProjectId !== null &&
			authoritativeBoardProjectId !== currentProjectId;
		if (!needsHydration) {
			hydrationRetryAttemptRef.current = 0;
			hydrationRetrySeriesProjectIdRef.current = null;
			// Hydrated (or no longer applicable) — this exact project no longer
			// gates its own hover preload. Other projects were never gated by it.
			setSelectedProjectHydrating(null);
			return;
		}
		if (hydrationRetrySeriesProjectIdRef.current !== currentProjectId) {
			hydrationRetrySeriesProjectIdRef.current = currentProjectId;
			hydrationRetryAttemptRef.current = 0;
			hydrationRetryErrorNotifiedRef.current = false;
		}
		// Self-contained recursive scheduler: a retry effect that only fires once
		// per dependency change would never reschedule after a *failed* attempt,
		// since a failure changes none of this effect's inputs. The loop here
		// reschedules itself on every failure and stops only once the effect is
		// torn down (hydrated, project switched, or unmounted).
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const scheduleNext = () => {
			const attempt = hydrationRetryAttemptRef.current;
			// Only gate this exact project's own hover preload for a bounded
			// number of attempts; keep retrying past that at the capped interval,
			// but stop treating it as "this project's own fetch" for preload.
			setSelectedProjectHydrating(attempt < PROJECT_HYDRATION_PRELOAD_GATE_MAX_ATTEMPTS ? currentProjectId : null);
			const delay = Math.min(
				PROJECT_HYDRATION_RETRY_MAX_DELAY_MS,
				PROJECT_HYDRATION_RETRY_INITIAL_DELAY_MS * 2 ** attempt,
			);
			timer = setTimeout(async () => {
				if (cancelled) return;
				hydrationRetryAttemptRef.current = attempt + 1;
				const refresh = await requestProjectRefresh({ suppressErrorToast: true });
				if (cancelled) return;
				if (refresh.status === "applied") {
					// Hydrated — the dependency change this triggers will tear this
					// effect down; nothing left to reschedule.
					hydrationRetryErrorNotifiedRef.current = false;
					setSelectedProjectHydrating(null);
					return;
				}
				// A submitted recovery can still lose the reducer's revision fence.
				// Keep scheduling until an accepted apply tears down this effect.
				if (
					refresh.status === "failed" &&
					!hydrationRetryErrorNotifiedRef.current &&
					syncTargetProjectIdRef.current === currentProjectId
				) {
					hydrationRetryErrorNotifiedRef.current = true;
					notifyError("Still trying to load this project. Quarterdeck will keep retrying.", {
						key: "project-hydration-retry",
					});
				}
				scheduleNext();
			}, delay);
		};
		scheduleNext();
		return () => {
			cancelled = true;
			if (timer !== null) clearTimeout(timer);
			// Unmounting mid-gate must not leave the module-level gate stuck
			// pointing at a project nothing will ever clear it for again.
			setSelectedProjectHydrating(null);
		};
	}, [
		authoritativeBoardProjectId,
		currentProjectId,
		hasReceivedSnapshot,
		isDocumentVisible,
		isRuntimeReady,
		requestProjectRefresh,
		waitingOnPreview,
	]);

	const applied = lastAuthoritativeProjectStateRef.current;
	const liveBoardProjectId =
		isRuntimeReady && currentProjectId === authoritativeBoardProjectId ? authoritativeBoardProjectId : null;
	return {
		boardProjectId,
		appliedLiveProjectState: applied?.projectId === liveBoardProjectId ? applied.state : null,
		authoritativeBoardProjectId: liveBoardProjectId,
		projectPath,
		projectGit,
		isProjectMetadataPending,
		isServedFromBoardCache,
		refreshProjectState,
		resetProjectSyncState,
		setBoard,
		submitTaskPromptEdit,
		presentLifecycleBoard,
		flushBoardCommands,
		getAuthoritativeRevision,
		applyLifecycleProjectState,
	};
}
