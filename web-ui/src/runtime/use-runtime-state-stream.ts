import { normalizeDiagnosticErrorClass, QUARTERDECK_RUNTIME_PROTOCOL_VERSION } from "@runtime-contract";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useReducer, useRef } from "react";
import { handleBrowserDiagnosticsStreamMessage, recordBrowserEvent } from "@/diagnostics";
import { useStreamErrorHandler } from "@/hooks/notifications/use-stream-error-handler";
import { invalidateProjectBoardCache } from "@/runtime/project-board-cache";
import { consumeProjectPreload, invalidateProjectPreload } from "@/runtime/project-preload-cache";
import { fetchProjectState } from "@/runtime/project-state-query";
import { invalidateRuntimeConfig } from "@/runtime/runtime-config-invalidation";
import type { RuntimeProjectNotificationStateMap } from "@/runtime/runtime-notification-projects";
import { resolveRuntimeProtocolCompatibility } from "@/runtime/runtime-protocol-compatibility";
import {
	createInitialRuntimeStateStreamStore,
	type RuntimeStateStreamDomainAction,
	type RuntimeStateStreamStore,
	runtimeStateStreamReducer,
	type TaskBaseRefUpdate,
	type TaskTitleUpdate,
} from "@/runtime/runtime-state-stream-store";
import {
	type RuntimeStateStreamTransport,
	startRuntimeStateStreamTransport,
} from "@/runtime/runtime-state-stream-transport";
import { resolveStreamMessage } from "@/runtime/runtime-stream-dispatch";
import type {
	ProjectOrganization,
	RuntimeProjectMetadata,
	RuntimeProjectStateResponse,
	RuntimeProjectSummary,
	RuntimeStateStreamTaskReadyForReviewMessage,
} from "@/runtime/types";
import { sharedUiPreferences } from "@/storage/shared-ui-preferences";
import { followDesktopTheme } from "@/theme/companion-theme";

export type { TaskBaseRefUpdate, TaskTitleUpdate } from "@/runtime/runtime-state-stream-store";

const DESTINATION_REFRESH_TIMEOUT_MS = 5_000;

function startDestinationRefresh(
	projectId: string,
	finish: (projectState: RuntimeProjectStateResponse | null) => void,
) {
	const controller = new AbortController();
	let pending = true;
	const end = () => {
		if (!pending) return false;
		pending = false;
		window.clearTimeout(timeout);
		return true;
	};
	const retire = () => {
		if (!end()) return false;
		controller.abort();
		return true;
	};
	const timeout = window.setTimeout(() => {
		if (retire()) finish(null);
	}, DESTINATION_REFRESH_TIMEOUT_MS);
	const completed = fetchProjectState(projectId, controller.signal, "task-destination").then(
		(projectState) => {
			if (end()) finish(projectState);
		},
		(error: unknown) => {
			if (!end()) return;
			recordBrowserEvent(
				"browser.project_refresh_failed",
				{ errorClass: error instanceof Error ? normalizeDiagnosticErrorClass(error.name) : "UnknownError" },
				{ projectId },
				{ level: "warn", essential: true },
			);
			finish(null);
		},
	);
	return { retire, completed };
}

export interface ProjectStateRecovery {
	recoverProjectState: (
		projectId: string,
		state: RuntimeProjectStateResponse,
		minimumRevision: number,
		baseline: RuntimeProjectStateResponse | null,
	) => void;
}

export interface UseRuntimeStateStreamResult {
	currentProjectId: string | null;
	projects: RuntimeProjectSummary[];
	organization: ProjectOrganization | null;
	applyOrganization: (organization: ProjectOrganization) => void;
	applyProjectManagementResult: (project: RuntimeProjectSummary, state?: RuntimeProjectStateResponse) => void;
	projectState: RuntimeProjectStateResponse | null;
	projectMetadata: RuntimeProjectMetadata | null;
	notificationProjects: RuntimeProjectNotificationStateMap;
	latestTaskReadyForReview: RuntimeStateStreamTaskReadyForReviewMessage | null;
	latestTaskTitleUpdate: TaskTitleUpdate | null;
	latestTaskBaseRefUpdate: TaskBaseRefUpdate | null;
	streamError: string | null;
	isRuntimeDisconnected: boolean;
	hasReceivedSnapshot: boolean;
	isRuntimeReady: boolean;
	hasLiveProjectState: boolean;
	destinationRefresh?: RuntimeStateStreamStore["destinationRefresh"];
}

export function useRuntimeStateStream(
	requestedProjectId: string | null,
	{ taskDestination = false }: { taskDestination?: boolean } = {},
): UseRuntimeStateStreamResult & ProjectStateRecovery {
	const handleStreamError = useStreamErrorHandler();
	const streamGenerationRef = useRef(0);
	// invalidateRuntimeConfig() is for config that may actually have changed:
	// the very first snapshot this hook ever sees, and any snapshot that
	// follows a genuine disconnect/reconnect (the runtime may have changed
	// config while this client was offline). A deliberate project switch also
	// tears down and recreates the socket (see the effect below) and gets its
	// own fresh "snapshot" message, but nothing about global config changed
	// just because the user switched projects — explicit `config_changed`
	// messages already cover real mid-session config edits.
	const shouldInvalidateConfigOnNextSnapshotRef = useRef(true);
	const [state, dispatch] = useReducer(
		runtimeStateStreamReducer,
		requestedProjectId,
		createInitialRuntimeStateStreamStore,
	);
	useEffect(() => {
		if (state.isRuntimeReady) return followDesktopTheme();
	}, [state.isRuntimeReady]);
	const previousProjects = useRef<RuntimeProjectSummary[]>([]);
	useLayoutEffect(() => {
		const previousById = new Map(previousProjects.current.map((project) => [project.id, project]));
		for (const project of state.projects) {
			const previous = previousById.get(project.id);
			if (!previous) {
				continue;
			}
			previousById.delete(project.id);
			const pathChanged = previous.path !== project.path;
			const availabilityChanged =
				(previous.availability?.status ?? "available") !== (project.availability?.status ?? "available");
			if (pathChanged || availabilityChanged) {
				// A hover preview must not show a previous location or availability.
				invalidateProjectPreload(project.id);
			}
			// The board cache is project-owned presentation reused for unavailable projects; only a path change stales its path/git fields.
			if (pathChanged) {
				invalidateProjectBoardCache(project.id);
			}
		}
		for (const removedProjectId of previousById.keys()) {
			invalidateProjectPreload(removedProjectId);
			invalidateProjectBoardCache(removedProjectId);
		}
		previousProjects.current = state.projects;
	}, [state.projects]);

	// Read navigation intent once when opening the socket. A later change of
	// surface ownership for the same project must not restart the transport.
	const shouldRefreshDestination = useEffectEvent(() => taskDestination && state.isRuntimeReady);
	useEffect(() => {
		const streamGeneration = streamGenerationRef.current + 1;
		streamGenerationRef.current = streamGeneration;
		let activeProjectId = requestedProjectId;
		let transport: RuntimeStateStreamTransport | null = null;
		const dispatchStreamAction = (action: RuntimeStateStreamDomainAction): void => {
			dispatch({ type: "stream_action", streamGeneration, action });
		};

		const refreshDestination = requestedProjectId !== null && shouldRefreshDestination();
		dispatch({
			type: "stream_generation_changed",
			streamGeneration,
			refreshDestination,
			preloadedProjectState: requestedProjectId ? consumeProjectPreload(requestedProjectId) : null,
			requestedProjectId,
		});

		// Move the switch's usual getState ahead of the cross-project snapshot.
		// A failed read leaves the socket and normal hydration recovery in charge.
		const destination = refreshDestination
			? startDestinationRefresh(requestedProjectId, (projectState) => {
					dispatchStreamAction({
						type: "destination_refresh_finished",
						projectId: requestedProjectId,
						projectState,
					});
				})
			: undefined;

		const retireDestinationRefresh = destination?.retire;
		transport = startRuntimeStateStreamTransport(requestedProjectId, {
			initialPriorityRead: destination?.completed,
			onConnected: () => {
				dispatchStreamAction({ type: "stream_connected" });
			},
			onDisconnected: (message) => {
				retireDestinationRefresh?.();
				// A genuine disconnect (network drop, server error) — unlike a
				// deliberate project switch — means config may have changed while
				// this client could not hear about it. Invalidate once on reconnect.
				shouldInvalidateConfigOnNextSnapshotRef.current = true;
				dispatchStreamAction({
					type: "stream_disconnected",
					message,
				});
			},
			onMessage: (payload) => {
				if (payload.type === "snapshot") {
					const compatibility = resolveRuntimeProtocolCompatibility(
						payload.runtimeProtocolVersion,
						QUARTERDECK_RUNTIME_PROTOCOL_VERSION,
					);
					if (compatibility !== "compatible") {
						recordBrowserEvent(
							"browser.runtime_protocol_mismatch",
							{
								action: compatibility,
								browserBuildId: __QUARTERDECK_BUILD_ID__,
								runtimeBuildId: payload.runtimeBuildId ?? null,
								browserProtocolVersion: QUARTERDECK_RUNTIME_PROTOCOL_VERSION,
								runtimeProtocolVersion: payload.runtimeProtocolVersion ?? null,
							},
							{},
							{ level: "error", essential: true },
						);
						retireDestinationRefresh?.();
						transport?.dispose();
						dispatchStreamAction({
							type: "stream_disconnected",
							message:
								"Quarterdeck's renderer and runtime are incompatible. Save your drafts, then restart Quarterdeck.",
						});
						return;
					}
					transport?.acceptCurrentConnection();
					// A real missing board hands off to hydration recovery. An HTTP
					// result that started before that recovery cannot supersede it.
					if (payload.projectState === null && retireDestinationRefresh?.() && requestedProjectId !== null) {
						dispatchStreamAction({
							type: "destination_refresh_finished",
							projectId: requestedProjectId,
							projectState: null,
						});
					}
					if (payload.uiPreferences) sharedUiPreferences.apply(payload.uiPreferences);
					if (shouldInvalidateConfigOnNextSnapshotRef.current) {
						shouldInvalidateConfigOnNextSnapshotRef.current = false;
						invalidateRuntimeConfig();
					}
				}
				if (payload.type === "ui_preferences") {
					sharedUiPreferences.apply(payload.preferences);
					return;
				}
				if (payload.type === "config_changed") {
					invalidateRuntimeConfig();
					return;
				}
				if (payload.type === "notification_presentation") {
					return;
				}
				if (handleBrowserDiagnosticsStreamMessage(payload)) {
					return;
				}
				if (payload.type === "error") handleStreamError(payload.message);
				const result = resolveStreamMessage(payload, {
					activeProjectId,
				});
				if (activeProjectId !== result.nextActiveProjectId) retireDestinationRefresh?.();
				activeProjectId = result.nextActiveProjectId;
				for (const action of result.actions) {
					dispatchStreamAction(action);
				}
				if (result.reconnectProjectId) {
					dispatchStreamAction({
						type: "requested_project_changed",
						preloadedProjectState: null,
						requestedProjectId: result.reconnectProjectId,
					});
					transport?.switchProject(result.reconnectProjectId);
				}
			},
		});

		return () => {
			retireDestinationRefresh?.();
			transport?.dispose();
		};
	}, [handleStreamError, requestedProjectId]);

	const { streamGeneration, connectionEpoch, fullStateEpoch } = state;
	const recoverProjectState = useCallback<ProjectStateRecovery["recoverProjectState"]>(
		(projectId, projectState, minimumRevision, baseline) => {
			dispatch({
				type: "stream_action",
				streamGeneration,
				action: {
					type: "project_state_recovered",
					projectId,
					projectState,
					connectionEpoch,
					fullStateEpoch,
					minimumRevision,
					baseline,
				},
			});
		},
		[streamGeneration, connectionEpoch, fullStateEpoch],
	);
	const applyOrganization = useCallback(
		(organization: ProjectOrganization) => dispatch({ type: "organization_updated", organization }),
		[],
	);
	const applyProjectManagementResult = useCallback(
		(project: RuntimeProjectSummary, projectState?: RuntimeProjectStateResponse) => {
			dispatch({ type: "project_management_updated", project, projectState });
		},
		[],
	);
	return {
		currentProjectId: state.currentProjectId,
		projects: state.projects,
		organization: state.organization,
		applyOrganization,
		applyProjectManagementResult,
		recoverProjectState,
		projectState: state.projectState,
		projectMetadata: state.projectMetadata,
		notificationProjects: state.notificationMemory.projects,
		latestTaskReadyForReview: state.latestTaskReadyForReview,
		latestTaskTitleUpdate: state.latestTaskTitleUpdate,
		latestTaskBaseRefUpdate: state.latestTaskBaseRefUpdate,
		streamError: state.streamError,
		isRuntimeDisconnected: state.isRuntimeDisconnected,
		hasReceivedSnapshot: state.hasReceivedSnapshot,
		isRuntimeReady: state.isRuntimeReady,
		hasLiveProjectState: state.hasLiveProjectState,
		destinationRefresh: state.destinationRefresh,
	};
}
