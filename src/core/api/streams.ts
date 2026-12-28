import { z } from "zod";
import { runtimeBoardCardSchema } from "./board.js";
import { diagnosticRecordEnvelopeSchema, diagnosticRecordingStateSchema } from "./diagnostics.js";
import {
	runtimeNotificationPreferencesSchema,
	runtimeNotificationPresentationStateSchema,
	runtimeStateStreamNotificationPreferencesMessageSchema,
	runtimeStateStreamNotificationPresentationMessageSchema,
} from "./notification-presentation.js";
import {
	runtimeStateStreamConfigChangedMessageSchema,
	runtimeStateStreamUiPreferencesMessageSchema,
	runtimeUiPreferencesSchema,
} from "./ui-preferences.js";

export * from "./notification-presentation.js";

import { projectOrganizationSchema } from "./project-organization.js";
import {
	runtimeProjectMetadataSchema,
	runtimeProjectStateResponseSchema,
	runtimeProjectSummarySchema,
} from "./project-state.js";
import { runtimeBoardColumnIdSchema } from "./shared.js";
import { runtimeTaskSessionSummarySchema } from "./task-session.js";

/** Upper bound on the prompt excerpt carried for an untitled notification task. */
export const RUNTIME_NOTIFICATION_TASK_PROMPT_PREVIEW_MAX = 200;

export function toNotificationTaskPromptPreview(prompt: string): string {
	// Usually only a prefix is needed. Grow it if collapsed whitespace leaves
	// the excerpt short; trimming each prefix avoids guessing at trailing space.
	const limit = RUNTIME_NOTIFICATION_TASK_PROMPT_PREVIEW_MAX;
	for (let end = limit * 2; ; end *= 2) {
		const preview = prompt.slice(0, end).replace(/\s+/g, " ").trim();
		if (preview.length >= limit || end >= prompt.length) return preview.slice(0, limit);
	}
}

/**
 * Minimal board-card identity attached to cross-project notification summaries,
 * so clients can label a task (for example in Activity) without loading that
 * project's board. Derived from the board read that already prunes the summaries.
 */
export const runtimeNotificationTaskCardSchema = z.object({
	taskId: z.string(),
	createdAt: z.number(),
	title: z.string().nullable(),
	promptPreview: z.string().max(RUNTIME_NOTIFICATION_TASK_PROMPT_PREVIEW_MAX),
	colorIndex: runtimeBoardCardSchema.shape.colorIndex,
	pinned: runtimeBoardCardSchema.shape.pinned,
	useWorktree: runtimeBoardCardSchema.shape.useWorktree,
	branch: runtimeBoardCardSchema.shape.branch,
	baseRef: runtimeBoardCardSchema.shape.baseRef.optional(),
	columnId: runtimeBoardColumnIdSchema,
});
export type RuntimeNotificationTaskCard = z.infer<typeof runtimeNotificationTaskCardSchema>;

export const runtimeStateStreamSnapshotMessageSchema = z.object({
	type: z.literal("snapshot"),
	// Artifact identity is diagnostic metadata, not contract compatibility.
	runtimeBuildId: z.string().min(1).optional(),
	// Missing on older runtimes; browsers must resolve compatibility before
	// consuming any snapshot state. Keep this field stable across protocol bumps.
	runtimeProtocolVersion: z.number().int().positive().optional(),
	currentProjectId: z.string().nullable(),
	projects: z.array(runtimeProjectSummarySchema),
	organization: projectOrganizationSchema.nullable().optional(),
	projectState: runtimeProjectStateResponseSchema.nullable(),
	projectMetadata: runtimeProjectMetadataSchema.nullable(),
	// Connection-time baseline for all managed projects; live updates continue
	// to arrive through task_notification messages.
	notificationSummariesByProject: z.record(z.string(), z.array(runtimeTaskSessionSummarySchema)).optional(),
	// Per-project ordering fence for the notification baseline. This prevents a
	// connection snapshot from replacing a newer live delta that reached the
	// browser while the snapshot was being assembled.
	notificationRevisionsByProject: z.record(z.string(), z.number().int().nonnegative()).optional(),
	// Card identity for the baseline summaries above. Optional: older runtimes omit it.
	notificationCardsByProject: z.record(z.string(), z.array(runtimeNotificationTaskCardSchema)).optional(),
	notificationPresentation: runtimeNotificationPresentationStateSchema.optional(),
	notificationPreferences: runtimeNotificationPreferencesSchema.optional(),
	uiPreferences: runtimeUiPreferencesSchema.optional(),
});
export type RuntimeStateStreamSnapshotMessage = z.infer<typeof runtimeStateStreamSnapshotMessageSchema>;

export const runtimeStateStreamProjectStateMessageSchema = z.object({
	type: z.literal("project_state_updated"),
	projectId: z.string(),
	projectState: runtimeProjectStateResponseSchema,
});
export type RuntimeStateStreamProjectStateMessage = z.infer<typeof runtimeStateStreamProjectStateMessageSchema>;

export const runtimeStateStreamTaskSessionsMessageSchema = z.object({
	type: z.literal("task_sessions_updated"),
	projectId: z.string(),
	summaries: z.array(runtimeTaskSessionSummarySchema),
});
export type RuntimeStateStreamTaskSessionsMessage = z.infer<typeof runtimeStateStreamTaskSessionsMessageSchema>;

export const runtimeStateStreamProjectsMessageSchema = z.object({
	type: z.literal("projects_updated"),
	currentProjectId: z.string().nullable(),
	projects: z.array(runtimeProjectSummarySchema),
	organization: projectOrganizationSchema.nullable().optional(),
});
export type RuntimeStateStreamProjectsMessage = z.infer<typeof runtimeStateStreamProjectsMessageSchema>;

export const runtimeStateStreamProjectMetadataMessageSchema = z.object({
	type: z.literal("project_metadata_updated"),
	projectId: z.string(),
	projectMetadata: runtimeProjectMetadataSchema,
});
export type RuntimeStateStreamProjectMetadataMessage = z.infer<typeof runtimeStateStreamProjectMetadataMessageSchema>;

export const runtimeStateStreamTaskReadyForReviewMessageSchema = z.object({
	type: z.literal("task_ready_for_review"),
	projectId: z.string(),
	taskId: z.string(),
	triggeredAt: z.number(),
});
export type RuntimeStateStreamTaskReadyForReviewMessage = z.infer<
	typeof runtimeStateStreamTaskReadyForReviewMessageSchema
>;

export const runtimeStateStreamTaskTitleUpdatedMessageSchema = z.object({
	type: z.literal("task_title_updated"),
	projectId: z.string(),
	taskId: z.string(),
	title: z.string(),
	autoGenerated: z.boolean().optional(),
});
export type RuntimeStateStreamTaskTitleUpdatedMessage = z.infer<typeof runtimeStateStreamTaskTitleUpdatedMessageSchema>;

export const runtimeStateStreamTaskBaseRefUpdatedMessageSchema = z.object({
	type: z.literal("task_base_ref_updated"),
	projectId: z.string(),
	taskId: z.string(),
	baseRef: z.string(),
});
export type RuntimeStateStreamTaskBaseRefUpdatedMessage = z.infer<
	typeof runtimeStateStreamTaskBaseRefUpdatedMessageSchema
>;

export const runtimeStateStreamTaskNotificationMessageSchema = z.object({
	type: z.literal("task_notification"),
	// Included for consistency with other message schemas and to support future
	// per-project notification settings (currently out of scope).
	projectId: z.string(),
	notificationRevision: z.number().int().nonnegative(),
	summaries: z.array(runtimeTaskSessionSummarySchema),
	removedTaskIds: z.array(z.string()).optional(),
	replace: z.boolean().optional(),
	// Card identity for `summaries` whose task is still on the board (including Trash, so
	// clients can exclude it). Absent when the board read failed; keep previous identity.
	cards: z.array(runtimeNotificationTaskCardSchema).optional(),
});
export type RuntimeStateStreamTaskNotificationMessage = z.infer<typeof runtimeStateStreamTaskNotificationMessageSchema>;

export const runtimeStateStreamErrorMessageSchema = z.object({
	type: z.literal("error"),
	message: z.string(),
});
export type RuntimeStateStreamErrorMessage = z.infer<typeof runtimeStateStreamErrorMessageSchema>;

export const runtimeConsoleLogLevelSchema = z.enum(["debug", "info", "warn", "error"]);
export type RuntimeConsoleLogLevel = z.infer<typeof runtimeConsoleLogLevelSchema>;

export const runtimeStateStreamDiagnosticsStateMessageSchema = z.object({
	type: z.literal("diagnostics_state"),
	runtimeInstanceId: z.string(),
	browserCapability: z.string(),
	consoleLogLevel: runtimeConsoleLogLevelSchema,
	recording: diagnosticRecordingStateSchema,
	recentRecords: z.array(diagnosticRecordEnvelopeSchema),
});
export type RuntimeStateStreamDiagnosticsStateMessage = z.infer<typeof runtimeStateStreamDiagnosticsStateMessageSchema>;

export const runtimeStateStreamDiagnosticRecordBatchMessageSchema = z.object({
	type: z.literal("diagnostic_record_batch"),
	records: z.array(diagnosticRecordEnvelopeSchema),
});
export type RuntimeStateStreamDiagnosticRecordBatchMessage = z.infer<
	typeof runtimeStateStreamDiagnosticRecordBatchMessageSchema
>;

export const runtimeStateStreamDiagnosticCaptureStateMessageSchema = z.object({
	type: z.literal("diagnostic_capture_state"),
	consoleLogLevel: runtimeConsoleLogLevelSchema,
	recording: diagnosticRecordingStateSchema,
});
export type RuntimeStateStreamDiagnosticCaptureStateMessage = z.infer<
	typeof runtimeStateStreamDiagnosticCaptureStateMessageSchema
>;

export const runtimeStateStreamDiagnosticSnapshotRequestMessageSchema = z.object({
	type: z.literal("diagnostic_snapshot_request"),
	nonce: z.string(),
	deadline: z.number().int().nonnegative(),
});
export type RuntimeStateStreamDiagnosticSnapshotRequestMessage = z.infer<
	typeof runtimeStateStreamDiagnosticSnapshotRequestMessageSchema
>;

export const runtimeStateStreamMessageSchema = z.discriminatedUnion("type", [
	runtimeStateStreamUiPreferencesMessageSchema,
	runtimeStateStreamConfigChangedMessageSchema,
	runtimeStateStreamSnapshotMessageSchema,
	runtimeStateStreamProjectStateMessageSchema,
	runtimeStateStreamTaskSessionsMessageSchema,
	runtimeStateStreamProjectsMessageSchema,
	runtimeStateStreamProjectMetadataMessageSchema,
	runtimeStateStreamTaskReadyForReviewMessageSchema,
	runtimeStateStreamTaskTitleUpdatedMessageSchema,
	runtimeStateStreamTaskBaseRefUpdatedMessageSchema,
	runtimeStateStreamTaskNotificationMessageSchema,
	runtimeStateStreamErrorMessageSchema,
	runtimeStateStreamDiagnosticsStateMessageSchema,
	runtimeStateStreamDiagnosticRecordBatchMessageSchema,
	runtimeStateStreamDiagnosticCaptureStateMessageSchema,
	runtimeStateStreamDiagnosticSnapshotRequestMessageSchema,
	runtimeStateStreamNotificationPresentationMessageSchema,
	runtimeStateStreamNotificationPreferencesMessageSchema,
]);
export type RuntimeStateStreamMessage = z.infer<typeof runtimeStateStreamMessageSchema>;

export const runtimeTerminalWsResizeMessageSchema = z.object({
	type: z.literal("resize"),
	cols: z.number().int().positive(),
	rows: z.number().int().positive(),
	pixelWidth: z.number().int().positive().optional(),
	pixelHeight: z.number().int().positive().optional(),
	/** When true, the server forces a redraw even if dimensions haven't changed.
	 *  Unix sends SIGWINCH; Windows performs a bounded ConPTY size nudge. */
	force: z.boolean().optional(),
});
export type RuntimeTerminalWsResizeMessage = z.infer<typeof runtimeTerminalWsResizeMessageSchema>;

export const runtimeTerminalWsStopMessageSchema = z.object({
	type: z.literal("stop"),
});
export type RuntimeTerminalWsStopMessage = z.infer<typeof runtimeTerminalWsStopMessageSchema>;

export const runtimeTerminalWsOutputAckMessageSchema = z.object({
	type: z.literal("output_ack"),
	bytes: z.number().int().nonnegative(),
});
export type RuntimeTerminalWsOutputAckMessage = z.infer<typeof runtimeTerminalWsOutputAckMessageSchema>;

export const runtimeTerminalWsRestoreCompleteMessageSchema = z.object({
	type: z.literal("restore_complete"),
});
export type RuntimeTerminalWsRestoreCompleteMessage = z.infer<typeof runtimeTerminalWsRestoreCompleteMessageSchema>;

export const runtimeTerminalWsRequestRestoreMessageSchema = z.object({
	type: z.literal("request_restore"),
});
export type RuntimeTerminalWsRequestRestoreMessage = z.infer<typeof runtimeTerminalWsRequestRestoreMessageSchema>;

export const runtimeTerminalWsClientMessageSchema = z.discriminatedUnion("type", [
	runtimeTerminalWsResizeMessageSchema,
	runtimeTerminalWsStopMessageSchema,
	runtimeTerminalWsOutputAckMessageSchema,
	runtimeTerminalWsRestoreCompleteMessageSchema,
	runtimeTerminalWsRequestRestoreMessageSchema,
]);
export type RuntimeTerminalWsClientMessage = z.infer<typeof runtimeTerminalWsClientMessageSchema>;

export const runtimeTerminalWsStateMessageSchema = z.object({
	type: z.literal("state"),
	summary: runtimeTaskSessionSummarySchema,
});
export type RuntimeTerminalWsStateMessage = z.infer<typeof runtimeTerminalWsStateMessageSchema>;

export const runtimeTerminalWsErrorMessageSchema = z.object({
	type: z.literal("error"),
	message: z.string(),
});
export type RuntimeTerminalWsErrorMessage = z.infer<typeof runtimeTerminalWsErrorMessageSchema>;

export const runtimeTerminalWsExitMessageSchema = z.object({
	type: z.literal("exit"),
	code: z.number().nullable(),
});
export type RuntimeTerminalWsExitMessage = z.infer<typeof runtimeTerminalWsExitMessageSchema>;

export const runtimeTerminalWsRestoreMessageSchema = z.object({
	type: z.literal("restore"),
	snapshot: z.string(),
	cols: z.number().int().positive().nullable().optional(),
	rows: z.number().int().positive().nullable().optional(),
});
export type RuntimeTerminalWsRestoreMessage = z.infer<typeof runtimeTerminalWsRestoreMessageSchema>;

export const runtimeTerminalWsServerMessageSchema = z.discriminatedUnion("type", [
	runtimeTerminalWsStateMessageSchema,
	runtimeTerminalWsErrorMessageSchema,
	runtimeTerminalWsExitMessageSchema,
	runtimeTerminalWsRestoreMessageSchema,
]);
export type RuntimeTerminalWsServerMessage = z.infer<typeof runtimeTerminalWsServerMessageSchema>;
