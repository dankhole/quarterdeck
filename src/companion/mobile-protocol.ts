import { z } from "zod";
import type { RuntimeTaskIndicatorKind } from "../core/api/task-indicators.js";
import { APP_THEME_IDS } from "../core/app-themes.js";
import { mobileLaunchCatalogSchema, mobileLaunchChoiceSchema } from "./mobile-launch-options.js";
import { mobileTaskColorPattern } from "./mobile-task-card-color.js";

/** Relay mobile workflow v1. */
export const MOBILE_PROTOCOL_VERSION = 1;
export const MOBILE_MAX_REQUEST_BYTES = 6 * 1024;
export const MOBILE_MAX_SNAPSHOT_BYTES = 180 * 1024;
export const MOBILE_MAX_SNAPSHOT_TASKS = 512;
// Leave room for an exact task alongside worst-case JSON-escaped discovery labels.
export const MOBILE_TASK_PAGE_SIZE = 32;
export const MOBILE_MAX_OUTPUT_BYTES = 32 * 1024;
export const MOBILE_MAX_CONVERSATION_BYTES = 128 * 1024;

const id = z.string().min(1).max(128);
const operationId = z.uuid();
const project = { projectId: id, projectToken: id };
const task = { taskId: id, taskCreatedAt: z.number().int().nonnegative() };
const sessionInstanceId = id;
/** Effective settings are full values, not optional saved launch defaults or provider-native payloads. */
export const mobileLiveSettingsValueSchema = z.discriminatedUnion("agentId", [
	z.strictObject({
		agentId: z.literal("pi"),
		model: z.string().min(1).max(256),
		provider: id.optional(),
		thinking: id,
	}),
	z.strictObject({ agentId: z.literal("claude"), model: z.string().min(1).max(256), thinking: id }),
	z.strictObject({ agentId: z.literal("codex"), model: z.string().min(1).max(256), thinking: id }),
]);
const liveSession = { ...project, ...task, sessionInstanceId, launchId: id };
const revision = z.number().int().nonnegative();
const cursor = z.string().min(1).max(512);
const workspaceBaseRef = z
	.string()
	.min(1)
	.refine((ref) => ref.trim().length > 0)
	.nullable();
// Display hints, not refs that the phone can use for any Git or workspace operation.
export const mobileTaskRefSchema = z
	.string()
	.min(1)
	.max(128, { abort: true })
	.refine(
		(ref) =>
			!/[\s\p{Cc}\p{Cf}\p{Cs}~^:?*[\\]/u.test(ref) &&
			ref !== "@" &&
			!ref.startsWith("-") &&
			!ref.endsWith(".") &&
			!ref.includes("..") &&
			!ref.includes("@{") &&
			ref.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock")),
		{ message: "Invalid mobile task ref label" },
	);
const mobileTaskIdentityFields = {
	/** A resolved desktop tint, not CSS or a status signal. */
	taskColor: z.string().regex(mobileTaskColorPattern).optional(),
	branch: mobileTaskRefSchema.optional(),
	/** Display as “from <baseRef>” only when there is no displayable branch. */
	baseRef: mobileTaskRefSchema.optional(),
	/** Omitted when assignment is unknown or isolated. */
	shared: z.literal(true).optional(),
};
const hasAtMostOneTaskRef = ({ branch, baseRef }: { branch?: string; baseRef?: string }) =>
	branch === undefined || baseRef === undefined;

const mobileWorkspaceSchema = z.strictObject({ baseRef: workspaceBaseRef });
const mobileCreateWorkspaceSchema = z.strictObject({ useWorktree: z.boolean(), baseRef: workspaceBaseRef });
const mobileTaskDelegationSchema = z
	.strictObject({
		// null is deliberate for a user-blocking Claude/Codex subagent wait: active
		// background work is unknown/not applicable, not reported as zero.
		activeBackgroundCount: z.number().int().min(1).max(999).nullable(),
		waitingForUserCount: z.number().int().min(0).max(32),
	})
	.refine((value) => value.activeBackgroundCount !== null || value.waitingForUserCount > 0, {
		message: "Mobile delegation is present only for positive activity",
	});
const displayTheme = z.enum(APP_THEME_IDS).optional();
// Tag only aggregate projection limits. Invalid fields, including individual overlong
// strings, remain protocol failures rather than evidence that a project is too large.
const projectionLimit = { message: "Mobile projection exceeds the relay budget", params: { projectionLimit: true } };
const boundedSnapshot = <T extends z.ZodType>(schema: T) =>
	schema.refine(
		(value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= MOBILE_MAX_SNAPSHOT_BYTES,
		projectionLimit,
	);
const completeList = <T extends z.ZodType>(item: T) =>
	z.array(item).refine((items) => items.length <= MOBILE_MAX_SNAPSHOT_TASKS, projectionLimit);

/** Project tokens are grant-scoped opaque location fences, not filesystem paths or authorization by themselves. */
export const mobileProjectSchema = z.strictObject({
	...project,
	name: z.string().min(1).max(120),
});
const mobileTaskFieldsSchema = z.strictObject({
	...task,
	...mobileTaskIdentityFields,
	pinned: z.literal(true).optional(),
	/** Positive desktop checkout evidence only; omission does not mean clean. */
	hasUncommittedChanges: z.literal(true).optional(),
	title: z.string().max(200),
	columnId: z.enum(["in_progress", "review"]),
	indicator: z
		.enum([
			"idle",
			"running",
			"unconfirmed",
			"approval_required",
			"response_pending",
			"interaction_unknown",
			"review_ready",
			"needs_input",
			"completed",
			"error",
			"stalled",
			"interrupted",
		] as const satisfies readonly RuntimeTaskIndicatorKind[])
		.nullable(),
	state: z.enum(["none", "running", "review", "needs_input", "error"]),
	preview: z.string().max(500).nullable(),
	sessionInstanceId: sessionInstanceId.nullable(),
	// Opaque launch/owner identity, minted only for the exact PTY-backed agent session.
	launchId: id.nullable(),
	canStart: z.boolean(),
	canStop: z.boolean(),
	canInput: z.boolean(),
	/** Saved starting preferences, never a live model/status report. */
	launch: mobileLaunchChoiceSchema.optional(),
	/** Opaque aggregate activity only; provider text, hook details, and IDs never cross this boundary. */
	delegation: mobileTaskDelegationSchema.optional(),
});
export const mobileTaskSchema = mobileTaskFieldsSchema.refine(hasAtMostOneTaskRef);
export type MobileProject = z.infer<typeof mobileProjectSchema>;
export type MobileTask = z.infer<typeof mobileTaskSchema>;

/** Discovery rows carry neither session identities nor action flags. */
const discoveryFields = mobileTaskFieldsSchema.pick({
	taskId: true,
	taskCreatedAt: true,
	taskColor: true,
	branch: true,
	baseRef: true,
	shared: true,
	pinned: true,
	hasUncommittedChanges: true,
	title: true,
	columnId: true,
	indicator: true,
	state: true,
});
const discoveryRow = discoveryFields.refine(hasAtMostOneTaskRef);
export type MobileDiscoveryRow = z.infer<typeof discoveryRow>;
export const mobileActivityTaskSchema = discoveryFields
	.extend({ ...project, projectName: z.string().min(1).max(120), preview: mobileTaskFieldsSchema.shape.preview })
	.refine(hasAtMostOneTaskRef);
export type MobileActivityTask = z.infer<typeof mobileActivityTaskSchema>;

/** Reuse operationId and the exact payload after a lost acknowledgement; never generate a second ID to retry. */
export const mobileRequestSchema = z
	.discriminatedUnion("kind", [
		// Authenticated relay transport may opt into push after this bounded read.
		z.strictObject({ kind: z.literal("projects"), push: z.literal(true).optional() }),
		z.strictObject({ kind: z.literal("activity") }),
		z.strictObject({ kind: z.literal("snapshot"), ...project }),
		// Separate opt-in read: never add fields to a legacy request or return a partial snapshot.
		z.strictObject({
			kind: z.literal("taskPage"),
			...project,
			page: z.number().int().nonnegative(),
			focus: z.strictObject(task).optional(),
		}),
		z.strictObject({ kind: z.literal("models"), ...project, agentId: mobileLaunchCatalogSchema.shape.agentId }),
		z.strictObject({ kind: z.literal("liveSettings"), ...liveSession }),
		z.strictObject({
			kind: z.literal("changeLiveSettings"),
			...liveSession,
			operationId,
			expected: mobileLiveSettingsValueSchema,
			choice: mobileLiveSettingsValueSchema,
		}),
		z.strictObject({ kind: z.literal("trashList"), ...project }),
		/** Read-only: exact card incarnation; unlike Start, inactive conversations need no revision or operation ID. */
		z.strictObject({ kind: z.literal("conversation"), ...project, ...task, refresh: z.boolean().optional() }),
		z.strictObject({
			kind: z.literal("create"),
			...project,
			operationId,
			// Client-generated identity makes a saved create receipt retry unambiguous. Create NEVER starts an agent.
			taskId: z.uuid(),
			taskCreatedAt: task.taskCreatedAt,
			expectedRevision: revision,
			prompt: z.string().min(1).max(4096),
			title: z.string().max(200).nullable(),
			launch: mobileLaunchChoiceSchema.optional(),
			/** Omitted by legacy phones: save in the shared checkout. */
			workspace: mobileCreateWorkspaceSchema.optional(),
		}),
		z.strictObject({
			kind: z.literal("trash"),
			...project,
			operationId,
			...task,
			expectedRevision: revision,
			sourceColumnId: z.enum(["in_progress", "review"]),
			sessionInstanceId: sessionInstanceId.nullable(),
			launchId: id.nullable(),
		}),
		z.strictObject({ kind: z.literal("restore"), ...project, operationId, ...task, expectedRevision: revision }),
		z.strictObject({ kind: z.literal("start"), ...project, operationId, ...task, expectedRevision: revision }),
		z.strictObject({
			kind: z.literal("stop"),
			...project,
			operationId,
			...task,
			sessionInstanceId,
			launchId: id,
		}),
		z.strictObject({
			kind: z.literal("output"),
			...project,
			...task,
			sessionInstanceId,
			launchId: id,
			cursor: cursor.nullable(),
		}),
		z
			.strictObject({
				kind: z.literal("input"),
				...project,
				operationId,
				...task,
				sessionInstanceId,
				launchId: id,
				// Only LF may separate pasted lines. CR (an Enter keystroke), Escape,
				// DEL, format controls and terminal protocols are never phone input.
				text: z
					.string()
					.min(1)
					.max(4096)
					.refine((text) => !/[\p{Cc}\p{Cf}]/u.test(text.replaceAll("\n", ""))),
				intent: z.enum(["write", "submit"]),
				// Old desktops reject unknown fields in this strict request. This marker
				// prevents a new phone's multiline text reaching an older raw-input path.
				multiline: z.literal(true).optional(),
			})
			.refine(
				(input) =>
					input.multiline === true
						? input.intent === "submit" && input.text.includes("\n")
						: !input.text.includes("\n"),
				{
					message: "Multiline input requires an explicit paste-capable submit",
				},
			),
		z.strictObject({ kind: z.literal("operation"), ...project, operationId }),
	])
	.refine((value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= MOBILE_MAX_REQUEST_BYTES, {
		message: "Mobile request exceeds the relay frame budget",
	});
export type MobileRequest = z.infer<typeof mobileRequestSchema>;

/** Unknown is not failure: lost acknowledgements and missing/pruned receipts require desktop reconciliation. */
export const mobileOperationSchema = z.strictObject({
	operationId,
	status: z.enum(["pending", "completed", "completed_with_warning", "failed", "superseded", "unknown"]),
	// A missing/pruned input receipt is unknown, not proof that bytes were not delivered. Never auto-retry input.
	// The same outcome codes apply to saved-create receipts and lifecycle operations where meaningful.
	outcomeCode: z
		.enum([
			"completed",
			"completed_with_warning",
			"already_applied",
			"busy",
			"identity_conflict",
			"stale_task",
			"invalid_transition",
			"revision_conflict",
			"stop_timed_out",
			"stop_failed",
			"worktree_failed",
			"session_start_failed",
			"compensation_failed",
			"superseded",
			"internal_error",
		])
		.nullable(),
});
export type MobileOperation = z.infer<typeof mobileOperationSchema>;

const failureCode = z.enum([
	"invalid_request",
	"not_paired",
	"project_unavailable",
	"project_changed",
	"task_changed",
	"stale_session",
	"revision_conflict",
	"operation_conflict",
	"not_supported",
	"too_large",
	"unavailable",
]);
const output = z
	.strictObject({
		kind: z.literal("output"),
		...project,
		...task,
		sessionInstanceId,
		launchId: id,
		// reset is a bounded replacement snapshot: discard previously displayed output before these chunks.
		// unavailable is not an empty or successful stream; it carries no replacement output.
		status: z.enum(["ok", "reset", "unavailable"]),
		// Cursor is opaque and scoped to the project, task incarnation and exact launch. A reset never splices sessions.
		cursor: cursor.nullable(),
		// Plain rendered text, never a raw PTY control stream or provider lifecycle evidence.
		chunks: z
			.array(
				z
					.string()
					.max(4096)
					.refine((text) => !/[\p{Cc}\p{Cf}]/u.test(text.replaceAll("\n", "").replaceAll("\t", ""))),
			)
			.max(32),
		hasMore: z.boolean(),
	})
	.refine(
		(value) =>
			value.status !== "unavailable" || (value.cursor === null && value.chunks.length === 0 && !value.hasMore),
		{
			message: "Unavailable output cannot claim stream progress",
		},
	)
	.refine((value) => new TextEncoder().encode(value.chunks.join("")).byteLength <= MOBILE_MAX_OUTPUT_BYTES, {
		message: "Mobile output page exceeds budget",
	});

/** A conversation is a bounded replacement snapshot, not a terminal stream or an input authority.
 * Generation is opaque and changes with task/session identity; entry IDs are stable within it.
 * Fallbacks are separately labeled authoritative card/summary text, NEVER transcript turns.
 */
const conversationEntry = z.discriminatedUnion("role", [
	z.strictObject({
		id,
		role: z.literal("user"),
		text: z
			.string()
			.min(1)
			.max(32 * 1024),
		recordedAt: z.number().finite().optional(),
	}),
	z.strictObject({
		id,
		role: z.literal("assistant"),
		text: z
			.string()
			.min(1)
			.max(32 * 1024),
		recordedAt: z.number().finite().optional(),
	}),
	z.strictObject({
		id,
		role: z.literal("boundary"),
		text: z.literal(""),
		boundaryKind: z.enum(["started", "resumed", "restarted", "compacted", "interrupted", "history_gap"]),
	}),
]);
const conversation = z
	.strictObject({
		kind: z.literal("conversation"),
		...project,
		...task,
		generation: id,
		/** Persisted history is not proof of active provider work or input authority. */
		liveness: z.enum(["historical", "current_launch_persisted"]),
		entries: z.array(conversationEntry).max(28),
		availability: z.enum(["available", "degraded", "unavailable"]),
		partial: z.boolean(),
		fallback: z
			.array(z.strictObject({ label: z.enum(["task_prompt", "saved_reply"]), text: z.string().min(1).max(4096) }))
			.max(2),
	})
	.refine((value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= MOBILE_MAX_CONVERSATION_BYTES, {
		message: "Mobile conversation exceeds the relay projection budget",
	});
export type MobileConversation = z.infer<typeof conversation>;

/** All responses are explicit allowlisted projections; never return board, session, PTY or receipt objects. */
export const mobileResponseSchema = z.discriminatedUnion("kind", [
	boundedSnapshot(
		z.strictObject({
			kind: z.literal("projects"),
			theme: displayTheme,
			projects: z.array(mobileProjectSchema).max(256),
		}),
	),
	boundedSnapshot(
		z.strictObject({
			kind: z.literal("activity"),
			theme: displayTheme,
			partial: z.boolean(),
			tasks: z.array(mobileActivityTaskSchema).max(64),
		}),
	),
	boundedSnapshot(
		z.strictObject({
			kind: z.literal("snapshot"),
			theme: displayTheme,
			...project,
			projectName: z.string().min(1).max(120),
			revision,
			/** Only the desktop's current usable Git base; never a phone-supplied arbitrary ref. */
			workspace: mobileWorkspaceSchema.optional(),
			launchAgentId: mobileLaunchCatalogSchema.shape.agentId.optional(),
			trashEnabled: z.literal(true).optional(),
			tasks: completeList(mobileTaskSchema),
		}),
	),
	boundedSnapshot(
		z.strictObject({
			kind: z.literal("taskPage"),
			theme: displayTheme,
			...project,
			projectName: z.string().min(1).max(120),
			revision,
			page: z.number().int().nonnegative(),
			total: z.number().int().nonnegative(),
			rows: z.array(discoveryRow).max(MOBILE_TASK_PAGE_SIZE),
			/** Only the explicitly requested incarnation, independent of its position on the board. */
			focusedTask: mobileTaskSchema.optional(),
		}),
	),
	boundedSnapshot(z.strictObject({ kind: z.literal("models"), ...project, ...mobileLaunchCatalogSchema.shape })),
	boundedSnapshot(
		z
			.strictObject({
				kind: z.literal("liveSettings"),
				...liveSession,
				status: z.enum(["ready", "busy", "unsupported", "unknown"]),
				current: mobileLiveSettingsValueSchema.optional(),
				catalog: mobileLaunchCatalogSchema.optional(),
			})
			.refine(
				(value) =>
					value.status === "ready"
						? value.current !== undefined && value.catalog !== undefined
						: value.current === undefined && value.catalog === undefined,
				{
					message: "Only ready live settings carry confirmed current settings and catalog",
				},
			),
	),
	boundedSnapshot(
		z.strictObject({
			kind: z.literal("trashList"),
			...project,
			revision,
			tasks: completeList(
				z
					.strictObject({ ...task, ...mobileTaskIdentityFields, title: z.string().max(200) })
					.refine(hasAtMostOneTaskRef),
			),
		}),
	),
	z.strictObject({ kind: z.literal("mutation"), ...project, operation: mobileOperationSchema }),
	z.strictObject({ kind: z.literal("operation"), ...project, operation: mobileOperationSchema }),
	output,
	conversation,
	z.strictObject({ kind: z.literal("error"), code: failureCode }),
]);
export type MobileResponse = z.infer<typeof mobileResponseSchema>;

export function parseMobileRequest(value: unknown): MobileRequest {
	return mobileRequestSchema.parse(value);
}
export function parseMobileResponse(value: unknown): MobileResponse {
	return mobileResponseSchema.parse(value);
}
