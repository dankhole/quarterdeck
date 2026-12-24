/**
 * Factory functions for RuntimeStateStream messages.
 *
 * Each function constructs one message type from the discriminated union.
 * Centralizing construction here replaces inline object literals scattered
 * across RuntimeStateHub, making call sites one-liners and keeping the
 * message shape in one place.
 */
import type {
	DiagnosticRecordEnvelope,
	DiagnosticRecordingState,
	LogLevel,
	RuntimeProjectMetadata,
	RuntimeProjectStateResponse,
	RuntimeProjectSummary,
	RuntimeStateStreamDiagnosticCaptureStateMessage,
	RuntimeStateStreamDiagnosticRecordBatchMessage,
	RuntimeStateStreamDiagnosticSnapshotRequestMessage,
	RuntimeStateStreamDiagnosticsStateMessage,
	RuntimeStateStreamErrorMessage,
	RuntimeStateStreamProjectMetadataMessage,
	RuntimeStateStreamProjectStateMessage,
	RuntimeStateStreamProjectsMessage,
	RuntimeStateStreamSnapshotMessage,
	RuntimeStateStreamTaskBaseRefUpdatedMessage,
	RuntimeStateStreamTaskNotificationMessage,
	RuntimeStateStreamTaskReadyForReviewMessage,
	RuntimeStateStreamTaskSessionsMessage,
	RuntimeStateStreamTaskTitleUpdatedMessage,
	RuntimeTaskSessionSummary,
} from "../core";
import type { ProjectOrganization } from "../core/api/project-organization.js";
import { QUARTERDECK_RUNTIME_PROTOCOL_VERSION } from "../core/api/runtime-protocol";
import type { RuntimeNotificationTaskCard } from "../core/api/streams.js";

/**
 * Browsers never read provider ordering receipts or local interrupt fences;
 * sessions.json retains that content-free evidence for ordering hydration.
 * Strip the optional fence and keep the older receipt fields present and empty
 * so legacy browser wire shapes remain unchanged.
 */
export function toBrowserTaskSessionSummary(summary: RuntimeTaskSessionSummary): RuntimeTaskSessionSummary {
	if (
		summary.recentProviderHookDeliveryIds.length === 0 &&
		summary.recentProviderHookOrderObservations.length === 0 &&
		summary.localForegroundInterrupt === undefined
	) {
		return summary;
	}
	const browserSummary = { ...summary, recentProviderHookDeliveryIds: [], recentProviderHookOrderObservations: [] };
	delete browserSummary.localForegroundInterrupt;
	return browserSummary;
}

function toBrowserTaskSessionSummaries(summaries: RuntimeTaskSessionSummary[]): RuntimeTaskSessionSummary[] {
	return summaries.map(toBrowserTaskSessionSummary);
}

function toBrowserTaskSessionSummaryRecord(
	sessions: Record<string, RuntimeTaskSessionSummary>,
): Record<string, RuntimeTaskSessionSummary> {
	return Object.fromEntries(
		Object.entries(sessions).map(([taskId, summary]) => [taskId, toBrowserTaskSessionSummary(summary)]),
	);
}

/** Browser-facing copy of authoritative project state; see `toBrowserTaskSessionSummary`. */
export function toBrowserProjectStateResponse<T extends RuntimeProjectStateResponse>(projectState: T): T {
	return { ...projectState, sessions: toBrowserTaskSessionSummaryRecord(projectState.sessions) };
}

interface BrowserSessionResponse {
	state?: RuntimeProjectStateResponse;
	summary?: RuntimeTaskSessionSummary | null;
}

/** Browser-facing copy of a tRPC response carrying project `state` and/or a session `summary`. */
export function toBrowserSessionResponse<T extends BrowserSessionResponse>(response: T): T {
	const browserResponse: T = { ...response };
	if (response.state) browserResponse.state = toBrowserProjectStateResponse(response.state);
	if (response.summary) browserResponse.summary = toBrowserTaskSessionSummary(response.summary);
	return browserResponse;
}

/** Refresh ephemeral workspace sessions at the tRPC boundary, not in command results. */
export function toBrowserProjectSessionResponse<T extends BrowserSessionResponse>(
	response: T,
	project: {
		projectStateForClient: (projectId: string, state: RuntimeProjectStateResponse) => RuntimeProjectStateResponse;
	},
	projectId: string,
): T {
	return toBrowserSessionResponse(
		response.state ? { ...response, state: project.projectStateForClient(projectId, response.state) } : response,
	);
}

export function buildSnapshotMessage(
	runtimeBuildId: string,
	currentProjectId: string | null,
	projects: RuntimeProjectSummary[],
	projectState: RuntimeProjectStateResponse | null,
	notificationSummariesByProject: Record<string, RuntimeTaskSessionSummary[]> = {},
	notificationRevisionsByProject: Record<string, number> = {},
	organization?: ProjectOrganization | null,
	notificationCardsByProject?: Record<string, RuntimeNotificationTaskCard[]>,
): RuntimeStateStreamSnapshotMessage {
	return {
		type: "snapshot",
		runtimeBuildId,
		runtimeProtocolVersion: QUARTERDECK_RUNTIME_PROTOCOL_VERSION,
		currentProjectId,
		projects,
		...(organization !== undefined ? { organization } : {}),
		projectState: projectState ? toBrowserProjectStateResponse(projectState) : null,
		projectMetadata: null,
		notificationSummariesByProject: Object.fromEntries(
			Object.entries(notificationSummariesByProject).map(([projectId, summaries]) => [
				projectId,
				toBrowserTaskSessionSummaries(summaries),
			]),
		),
		notificationRevisionsByProject,
		...(notificationCardsByProject === undefined ? {} : { notificationCardsByProject }),
	};
}

export function buildProjectStateUpdatedMessage(
	projectId: string,
	projectState: RuntimeProjectStateResponse,
): RuntimeStateStreamProjectStateMessage {
	return {
		type: "project_state_updated",
		projectId,
		projectState: toBrowserProjectStateResponse(projectState),
	};
}

export function buildProjectMetadataUpdatedMessage(
	projectId: string,
	projectMetadata: RuntimeProjectMetadata,
): RuntimeStateStreamProjectMetadataMessage {
	return {
		type: "project_metadata_updated",
		projectId,
		projectMetadata,
	};
}

export function buildProjectsUpdatedMessage(
	currentProjectId: string | null,
	projects: RuntimeProjectSummary[],
	organization?: ProjectOrganization | null,
): RuntimeStateStreamProjectsMessage {
	return {
		type: "projects_updated",
		currentProjectId,
		projects,
		...(organization !== undefined ? { organization } : {}),
	};
}

export function buildTaskSessionsUpdatedMessage(
	projectId: string,
	summaries: RuntimeTaskSessionSummary[],
): RuntimeStateStreamTaskSessionsMessage {
	return {
		type: "task_sessions_updated",
		projectId,
		summaries: toBrowserTaskSessionSummaries(summaries),
	};
}

export function buildTaskReadyForReviewMessage(
	projectId: string,
	taskId: string,
): RuntimeStateStreamTaskReadyForReviewMessage {
	return {
		type: "task_ready_for_review",
		projectId,
		taskId,
		triggeredAt: Date.now(),
	};
}

export function buildTaskTitleUpdatedMessage(
	projectId: string,
	taskId: string,
	title: string,
	options?: { autoGenerated?: boolean },
): RuntimeStateStreamTaskTitleUpdatedMessage {
	return {
		type: "task_title_updated",
		projectId,
		taskId,
		title,
		...(options?.autoGenerated ? { autoGenerated: true } : undefined),
	};
}

export function buildTaskBaseRefUpdatedMessage(
	projectId: string,
	taskId: string,
	baseRef: string,
): RuntimeStateStreamTaskBaseRefUpdatedMessage {
	return {
		type: "task_base_ref_updated",
		projectId,
		taskId,
		baseRef,
	};
}

export function buildTaskNotificationMessage(
	projectId: string,
	notificationRevision: number,
	summaries: RuntimeTaskSessionSummary[],
	options?: { removedTaskIds?: string[]; replace?: boolean; cards?: RuntimeNotificationTaskCard[] },
): RuntimeStateStreamTaskNotificationMessage {
	return {
		type: "task_notification",
		projectId,
		notificationRevision,
		summaries: toBrowserTaskSessionSummaries(summaries),
		...(options?.removedTaskIds?.length ? { removedTaskIds: options.removedTaskIds } : undefined),
		...(options?.replace ? { replace: true } : undefined),
		...(options?.cards === undefined ? {} : { cards: options.cards }),
	};
}

export function buildErrorMessage(message: string): RuntimeStateStreamErrorMessage {
	return {
		type: "error",
		message,
	};
}

export function buildDiagnosticsStateMessage(input: {
	runtimeInstanceId: string;
	browserCapability: string;
	consoleLogLevel: LogLevel;
	recording: DiagnosticRecordingState;
	recentRecords: DiagnosticRecordEnvelope[];
}): RuntimeStateStreamDiagnosticsStateMessage {
	return {
		type: "diagnostics_state",
		...input,
	};
}

export function buildDiagnosticRecordBatchMessage(
	records: DiagnosticRecordEnvelope[],
): RuntimeStateStreamDiagnosticRecordBatchMessage {
	return {
		type: "diagnostic_record_batch",
		records,
	};
}

export function buildDiagnosticCaptureStateMessage(
	consoleLogLevel: LogLevel,
	recording: DiagnosticRecordingState,
): RuntimeStateStreamDiagnosticCaptureStateMessage {
	return {
		type: "diagnostic_capture_state",
		consoleLogLevel,
		recording,
	};
}

export function buildDiagnosticSnapshotRequestMessage(
	nonce: string,
	deadline: number,
): RuntimeStateStreamDiagnosticSnapshotRequestMessage {
	return {
		type: "diagnostic_snapshot_request",
		nonce,
		deadline,
	};
}
