// Owns the Map<taskId, RuntimeTaskSessionSummary> and all pure-data mutations.
// TerminalSessionManager delegates summary operations here; external callers
// (TRPC handlers, project-registry, shutdown-coordinator) read/mutate through
// this interface instead of reaching into the terminal layer.
//
// Designed as a synchronous, process-agnostic store so it maps 1:1 to a Go interface.

import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
	type CompletedAgentResponse,
	createTaggedLogger,
	normalizeRuntimeTaskSessionSummary,
	type RuntimeHookMetadata,
	type RuntimeTaskHookActivity,
	type RuntimeTaskProviderHookOrderObservation,
	type RuntimeTaskSessionSummary,
} from "../core";
import {
	getTaskReviewExitSessionInstanceId,
	isPiBackgroundPendingActivity,
	isPiModelStallActivity,
	sessionSummaryMatchesTask,
} from "../core/api/task-indicators";
import { boundCompletedReply, isForegroundCompletionHook } from "../core/foreground-completion.js";
import { describePiBackgroundPending } from "../core/pi-run-warning";
import { advanceLocalForegroundInterrupt, compactProviderHookOrderObservations } from "./hook-event-order";
import { deriveStartupRecoveryPolicy } from "./session-startup-recovery-policy";
import {
	inferLegacyOutstandingInteraction,
	type OutputInspectionSummary,
	reduceSessionTransition,
	type SessionTransitionEvent,
	type SessionTransitionResult,
} from "./session-state-machine";

const storeLog = createTaggedLogger("session-store");
const MAX_RECENT_PROVIDER_HOOK_DELIVERY_IDS = 128;
// Bounds open-turn history plus retained Claude tool identities.
// Evicting the previous turn's fence weakens restart replay, so keep it wide.
const MAX_RECENT_PROVIDER_HOOK_ORDER_OBSERVATIONS = 512;

export type { SessionTransitionEvent, SessionTransitionResult };

export interface SessionSummaryChange {
	/** Only presentation fields changed; durable writers skip this change. */
	presentationOnly: boolean;
}

type SessionSummaryListener = (summary: RuntimeTaskSessionSummary, change: SessionSummaryChange) => void;

/**
 * Hook bookkeeping a crash may lose without changing task meaning: delivery
 * dedupe and ordering receipts (an acknowledged hook is never redelivered),
 * activity text, timing, and presentation previews.
 */
const HOOK_BOOKKEEPING_SUMMARY_FIELDS: ReadonlySet<string> = new Set<keyof RuntimeTaskSessionSummary>([
	"updatedAt",
	"lastHookAt",
	"lastProviderHookOccurredAt",
	"recentProviderHookDeliveryIds",
	"recentProviderHookOrderObservations",
	"latestHookActivity",
	"progressMessage",
]);

function nativeWorkIdentity(summary: RuntimeTaskSessionSummary): unknown[] | null {
	const evidence = summary.nativeWorkEvidence;
	return evidence
		? [evidence.provider, evidence.sessionInstanceId, evidence.providerSessionId, evidence.turnId, evidence.promptId]
		: null;
}

/**
 * True when `next` differs from `previous` in anything that carries task
 * meaning. Unknown fields count as meaningful so new state fails toward
 * durability. Native work evidence is compared by identity: its refresh time
 * and hook name change on every tool hook, and cold hydration discards it.
 */
export function hasMeaningfulSessionSummaryChange(
	previous: RuntimeTaskSessionSummary,
	next: RuntimeTaskSessionSummary,
): boolean {
	const fields = new Set([...Object.keys(previous), ...Object.keys(next)]) as Set<keyof RuntimeTaskSessionSummary>;
	for (const field of fields) {
		if (HOOK_BOOKKEEPING_SUMMARY_FIELDS.has(field)) continue;
		if (field === "nativeWorkEvidence") {
			if (!isDeepStrictEqual(nativeWorkIdentity(previous), nativeWorkIdentity(next))) return true;
			continue;
		}
		if (!isDeepStrictEqual(previous[field], next[field])) return true;
	}
	return false;
}

interface SessionShutdownOptions {
	forceInterruptedTaskIds?: ReadonlySet<string>;
	stoppingTaskIds?: ReadonlySet<string>;
}

export interface SessionSummaryStore {
	// Reads
	getSummary(taskId: string): RuntimeTaskSessionSummary | null;
	getOutputInspectionSummary(taskId: string): OutputInspectionSummary | null;
	listSummaries(): RuntimeTaskSessionSummary[];

	// Lifecycle
	hydrateFromRecord(record: Record<string, RuntimeTaskSessionSummary>): void;
	ensureEntry(taskId: string): RuntimeTaskSessionSummary;
	removeEntry(taskId: string): void;

	// Low-level update (used by session-manager for PTY event patches)
	update(taskId: string, patch: Partial<RuntimeTaskSessionSummary>): RuntimeTaskSessionSummary | null;
	/** Presentation-only update; listeners see `presentationOnly` and durable writers skip it. */
	updatePresentation(
		taskId: string,
		patch: Pick<RuntimeTaskSessionSummary, "progressMessage">,
	): RuntimeTaskSessionSummary | null;

	// State machine transitions
	applySessionEvent(
		taskId: string,
		event: SessionTransitionEvent,
	): (SessionTransitionResult & { summary: RuntimeTaskSessionSummary }) | null;
	recordProviderHookReceipt(
		taskId: string,
		observation: RuntimeTaskProviderHookOrderObservation | null,
	): RuntimeTaskSessionSummary | null;

	// Domain mutations
	appendCompletedResponse(
		taskId: string,
		entry: { text: string; capturedAt: number },
	): RuntimeTaskSessionSummary | null;

	// Bulk operations
	markAllInterrupted(activeTaskIds: string[], options?: SessionShutdownOptions): RuntimeTaskSessionSummary[];

	// Recovery
	recoverStaleSession(taskId: string): RuntimeTaskSessionSummary | null;

	// Subscription
	onChange(listener: SessionSummaryListener): () => void;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function now(): number {
	return Date.now();
}

function createDefaultSummary(taskId: string): RuntimeTaskSessionSummary {
	return {
		taskId,
		sessionInstanceId: null,
		launchOperationId: null,
		state: "idle",
		agentId: null,
		sessionLaunchPath: null,
		resumeSessionId: null,
		pid: null,
		startedAt: null,
		updatedAt: now(),
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		lastProviderHookOccurredAt: null,
		recentProviderHookDeliveryIds: [],
		recentProviderHookOrderObservations: [],
		latestHookActivity: null,
		outstandingInteraction: null,
		nativeWorkEvidence: null,
		stalledSince: null,
		warningMessage: null,
		completedResponses: [],
	};
}

export function cloneSummary(summary: RuntimeTaskSessionSummary): RuntimeTaskSessionSummary {
	return {
		...summary,
		recentProviderHookDeliveryIds: [...summary.recentProviderHookDeliveryIds],
		recentProviderHookOrderObservations: summary.recentProviderHookOrderObservations.map((entry) => ({ ...entry })),
		...(summary.localForegroundInterrupt
			? {
					localForegroundInterrupt: {
						...summary.localForegroundInterrupt,
						toolUseIds: [...summary.localForegroundInterrupt.toolUseIds],
					},
				}
			: {}),
		latestHookActivity: summary.latestHookActivity ? { ...summary.latestHookActivity } : null,
		outstandingInteraction: summary.outstandingInteraction ? { ...summary.outstandingInteraction } : null,
		...(summary.subagentInteractions
			? { subagentInteractions: summary.subagentInteractions.map((entry) => ({ ...entry })) }
			: {}),
		initialWorkConfirmation: summary.initialWorkConfirmation ? { ...summary.initialWorkConfirmation } : null,
		nativeWorkEvidence: summary.nativeWorkEvidence ? { ...summary.nativeWorkEvidence } : null,
		...(summary.foregroundCompletion ? { foregroundCompletion: { ...summary.foregroundCompletion } } : {}),
		completedResponses: summary.completedResponses.map((entry) => ({ ...entry })),
	};
}

function isActiveState(state: RuntimeTaskSessionSummary["state"]): boolean {
	return state === "running" || state === "awaiting_review";
}

function buildNextHookActivity(
	previous: RuntimeTaskHookActivity | null,
	activity: Partial<RuntimeTaskHookActivity>,
): RuntimeTaskHookActivity | null {
	const normalizedHookEvent = activity.hookEventName?.toLowerCase() ?? "";
	const isSessionIdentityOnly =
		(normalizedHookEvent === "session_meta" ||
			normalizedHookEvent === "sessionstart" ||
			normalizedHookEvent === "backgroundsubagentcount") &&
		typeof activity.activityText !== "string" &&
		typeof activity.toolName !== "string" &&
		typeof activity.toolInputSummary !== "string" &&
		typeof activity.finalMessage !== "string" &&
		typeof activity.notificationType !== "string";
	if (activity.source === "pi" && (isPiModelStallActivity(previous) || isPiBackgroundPendingActivity(previous))) {
		// A replaced Pi extension no longer owns its old activity. Best-effort
		// tools can arrive after settlement or while a worker warning is active.
		// Worker counts, however, are routine updates within the same session.
		if (isSessionIdentityOnly && normalizedHookEvent !== "backgroundsubagentcount") return null;
		if (normalizedHookEvent.startsWith("toolexecution")) return previous;
	}
	if (isSessionIdentityOnly) {
		return previous;
	}

	const hasActivityUpdate =
		typeof activity.activityText === "string" ||
		typeof activity.toolName === "string" ||
		typeof activity.toolInputSummary === "string" ||
		typeof activity.finalMessage === "string" ||
		typeof activity.hookEventName === "string" ||
		typeof activity.notificationType === "string" ||
		typeof activity.source === "string";
	if (!hasActivityUpdate) {
		return previous;
	}

	const isNewEvent = typeof activity.hookEventName === "string" || typeof activity.notificationType === "string";
	return {
		activityText:
			typeof activity.activityText === "string"
				? activity.activityText
				: isNewEvent
					? null
					: (previous?.activityText ?? null),
		toolName: typeof activity.toolName === "string" ? activity.toolName : (previous?.toolName ?? null),
		toolInputSummary:
			typeof activity.toolInputSummary === "string"
				? activity.toolInputSummary
				: (previous?.toolInputSummary ?? null),
		finalMessage:
			typeof activity.finalMessage === "string"
				? activity.finalMessage
				: isNewEvent
					? null
					: (previous?.finalMessage ?? null),
		hookEventName:
			typeof activity.hookEventName === "string"
				? activity.hookEventName
				: isNewEvent
					? null
					: (previous?.hookEventName ?? null),
		notificationType:
			typeof activity.notificationType === "string"
				? activity.notificationType
				: isNewEvent
					? null
					: (previous?.notificationType ?? null),
		source: typeof activity.source === "string" ? activity.source : (previous?.source ?? null),
	};
}

function didHookActivityChange(
	previous: RuntimeTaskHookActivity | null,
	next: RuntimeTaskHookActivity | null,
): boolean {
	return (
		(next?.activityText ?? null) !== (previous?.activityText ?? null) ||
		(next?.toolName ?? null) !== (previous?.toolName ?? null) ||
		(next?.toolInputSummary ?? null) !== (previous?.toolInputSummary ?? null) ||
		(next?.finalMessage ?? null) !== (previous?.finalMessage ?? null) ||
		(next?.hookEventName ?? null) !== (previous?.hookEventName ?? null) ||
		(next?.notificationType ?? null) !== (previous?.notificationType ?? null) ||
		(next?.source ?? null) !== (previous?.source ?? null)
	);
}

function newForegroundCompletion(
	entry: RuntimeTaskSessionSummary,
	event: SessionTransitionEvent,
	transition: SessionTransitionResult,
	timestamp: number,
): RuntimeTaskSessionSummary["foregroundCompletion"] {
	if (event.type === "structured.turn_completed") {
		// A structured callback has no native turn/delivery ID. Coalesce a repeated
		// terminal projection, but never reuse an earlier native owner's review.
		if (
			entry.reviewReason === "hook" &&
			!entry.outstandingInteraction &&
			entry.foregroundCompletion?.id.startsWith("structured:")
		) {
			return undefined;
		}
		return { id: `structured:${randomUUID()}`, completedAt: timestamp };
	}
	if (event.type !== "provider.hook" || transition.hookMetadataMode !== "apply") return undefined;
	const { metadata } = event;
	if (!metadata || !isForegroundCompletionHook(event.event, metadata)) return undefined;
	const provider = metadata.source?.trim().toLowerCase();
	const work = entry.nativeWorkEvidence ?? entry.outstandingInteraction;
	const scope =
		provider === "claude" ? metadata.promptId?.trim() || work?.promptId : metadata.turnId?.trim() || work?.turnId;
	// Pi's pending and final settlements are two deliveries of one run. Without
	// a run identity, wait for the terminal settlement rather than counting both.
	if (!scope && event.event === "activity") return undefined;
	// A legacy Stop without either identity cannot prove another turn from an
	// already completed Review. A new foreground start admits a new result.
	if (!scope && !event.deliveryId && entry.reviewReason === "hook" && !work) return undefined;
	// Codex can switch conversations within one launch. Pi runs and Claude
	// prompts are launch-scoped; optional session metadata may arrive later.
	const launch = metadata.sessionInstanceId?.trim() || entry.sessionInstanceId;
	const session = provider === "codex" ? metadata.sessionId?.trim() || entry.resumeSessionId : null;
	// Claude may wake the same prompt after an unbounded shell/monitor Stop.
	// Ordering has admitted this activation; direct delivery and replay share its ID.
	const useDelivery = !scope || (provider === "claude" && event.deliveryId);
	const identity = useDelivery ? ["delivery", event.deliveryId ?? randomUUID()] : ["turn", scope];
	// Keep provider and delivery identifiers out of Activity and preferences.
	const id = createHash("sha256")
		.update(JSON.stringify([provider, launch, session, identity]))
		.digest("base64url");
	// Preserve Exit (including its recovery policy) rather than relabelling it
	// Hook. Only an admitted terminal replay binds a completion to that exit.
	const exitSessionInstanceId =
		event.event === "to_review" &&
		(event.sessionEvidence === "exited_replay" || event.sessionEvidence === "startup_replay") &&
		launch === getTaskReviewExitSessionInstanceId(entry)
			? launch
			: undefined;
	const previous = entry.foregroundCompletion;
	if (id === previous?.id) {
		// A Pi run may already have recorded its reply while background work deferred Review.
		return provider === "pi" && exitSessionInstanceId && !previous.exitSessionInstanceId
			? { ...previous, exitSessionInstanceId }
			: undefined;
	}
	return { id, completedAt: timestamp, ...(exitSessionInstanceId ? { exitSessionInstanceId } : {}) };
}

function buildHookMetadataPatch(
	taskId: string,
	entry: RuntimeTaskSessionSummary,
	metadata: RuntimeHookMetadata,
	timestamp: number,
): Partial<RuntimeTaskSessionSummary> | null {
	const previousActivity = entry.latestHookActivity;
	const normalizedSessionId = typeof metadata.sessionId === "string" ? metadata.sessionId : null;
	const nextResumeSessionId = normalizedSessionId ?? entry.resumeSessionId ?? null;
	const resumeSessionIdChanged = nextResumeSessionId !== (entry.resumeSessionId ?? null);
	// This count is current-launch Pi observation, never a foreground transition.
	// A metadata-only start can clear an old session; only a live native Pi run
	// can acquire a positive count. Foreign/stale provider identities cannot.
	const count = metadata.backgroundSubagentCount;
	const countEvent = metadata.hookEventName?.toLowerCase();
	const acceptsCount =
		metadata.source?.toLowerCase() === "pi" &&
		entry.agentId === "pi" &&
		metadata.sessionInstanceId === entry.sessionInstanceId &&
		Boolean(entry.sessionInstanceId) &&
		((countEvent === "session_meta" && count === 0) ||
			!entry.resumeSessionId ||
			metadata.sessionId === entry.resumeSessionId) &&
		(countEvent === "backgroundsubagentcount" ||
			countEvent === "agentstart" ||
			(countEvent === "session_meta" && count === 0));
	const nextCount =
		acceptsCount && count !== undefined ? (count === 0 ? null : count) : (entry.backgroundSubagentCount ?? null);
	const countChanged = nextCount !== (entry.backgroundSubagentCount ?? null);
	let activity = metadata;
	if (metadata.source === "pi" && typeof metadata.activityText !== "string") {
		const pendingCount =
			countEvent === "agentsettledbackgroundpending"
				? (entry.backgroundSubagentCount ?? 0)
				: countEvent === "modelresumed"
					? count
					: undefined;
		if (pendingCount !== undefined)
			activity = { ...metadata, activityText: describePiBackgroundPending(pendingCount) };
		if (countEvent === "modelstalled") activity = { ...metadata, activityText: "No model output yet" };
	}
	let nextActivity = buildNextHookActivity(previousActivity, activity);
	if (
		acceptsCount &&
		count !== undefined &&
		countEvent === "backgroundsubagentcount" &&
		nextActivity &&
		isPiBackgroundPendingActivity(nextActivity)
	) {
		const finalSuffix = nextActivity.activityText?.match(/ · Final: .*/u)?.[0] ?? "";
		nextActivity = { ...nextActivity, activityText: describePiBackgroundPending(count) + finalSuffix };
	}
	const activityChanged = didHookActivityChange(previousActivity, nextActivity);
	if (metadata.sessionId || resumeSessionIdChanged) {
		storeLog.debug("applyHookMetadata session-id check", {
			taskId,
			incomingSessionId: metadata.sessionId ?? null,
			normalizedSessionId,
			previousResumeSessionId: entry.resumeSessionId ?? null,
			nextResumeSessionId,
			resumeSessionIdChanged,
			activityChanged,
			hookEventName: metadata.hookEventName ?? null,
			source: metadata.source ?? null,
		});
	}
	if (!activityChanged && !resumeSessionIdChanged && !countChanged) {
		return null;
	}

	return {
		...(activityChanged
			? {
					lastHookAt: timestamp,
					latestHookActivity: nextActivity,
					stalledSince: null,
				}
			: {}),
		...(resumeSessionIdChanged ? { resumeSessionId: nextResumeSessionId } : {}),
		...(countChanged ? { backgroundSubagentCount: nextCount } : {}),
	};
}

// ── Implementation ───────────────────────────────────────────────────────────

export class InMemorySessionSummaryStore implements SessionSummaryStore {
	private readonly entries = new Map<string, RuntimeTaskSessionSummary>();
	private readonly listeners = new Set<SessionSummaryListener>();

	// ── Reads ─────────────────────────────────────────────────────────────

	getSummary(taskId: string): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		return entry ? cloneSummary(entry) : null;
	}

	// Keep per-chunk reads detached without copying hook history and replies.
	getOutputInspectionSummary(taskId: string): OutputInspectionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) return null;
		const { agentId, sessionInstanceId, state, reviewReason, outstandingInteraction } = entry;
		return {
			agentId,
			sessionInstanceId,
			state,
			reviewReason,
			outstandingInteraction: outstandingInteraction ? { ...outstandingInteraction } : null,
		};
	}

	listSummaries(): RuntimeTaskSessionSummary[] {
		return Array.from(this.entries.values()).map(cloneSummary);
	}

	// ── Lifecycle ─────────────────────────────────────────────────────────

	hydrateFromRecord(record: Record<string, RuntimeTaskSessionSummary>): void {
		for (const [taskId, summary] of Object.entries(record)) {
			const migrated = normalizeRuntimeTaskSessionSummary(cloneSummary(summary), {
				invalidateNativeWorkEvidence: true,
			});
			migrated.outstandingInteraction =
				migrated.outstandingInteraction ?? inferLegacyOutstandingInteraction(migrated);
			// Older runtimes kept uncompacted receipts; shrink them on the next write.
			migrated.recentProviderHookOrderObservations = compactProviderHookOrderObservations(
				migrated.recentProviderHookOrderObservations,
				MAX_RECENT_PROVIDER_HOOK_ORDER_OBSERVATIONS,
			);
			this.entries.set(taskId, migrated);
		}
	}

	ensureEntry(taskId: string): RuntimeTaskSessionSummary {
		const existing = this.entries.get(taskId);
		if (existing) {
			return cloneSummary(existing);
		}
		const created = createDefaultSummary(taskId);
		this.entries.set(taskId, created);
		return cloneSummary(created);
	}

	removeEntry(taskId: string): void {
		this.entries.delete(taskId);
	}

	// ── Low-level update ──────────────────────────────────────────────────

	update(taskId: string, patch: Partial<RuntimeTaskSessionSummary>): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		// A new launch must not relabel retained replies, hook evidence or resume
		// state from an earlier card that used the same ID.
		const previous =
			patch.taskCreatedAt !== undefined &&
			!sessionSummaryMatchesTask({ id: taskId, createdAt: patch.taskCreatedAt }, entry)
				? createDefaultSummary(taskId)
				: entry;
		const updated = normalizeRuntimeTaskSessionSummary({
			...previous,
			...patch,
			updatedAt: now(),
		});
		this.entries.set(taskId, updated);
		this.emit(updated);
		return cloneSummary(updated);
	}

	updatePresentation(
		taskId: string,
		patch: Pick<RuntimeTaskSessionSummary, "progressMessage">,
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		const updated = normalizeRuntimeTaskSessionSummary({
			...entry,
			...patch,
			updatedAt: now(),
		});
		this.entries.set(taskId, updated);
		// Normalization could change more than the patch; never let that skip a write.
		this.emit(updated, { presentationOnly: !hasMeaningfulSessionSummaryChange(entry, updated) });
		return cloneSummary(updated);
	}

	// ── State machine transitions ─────────────────────────────────────────

	applySessionEvent(
		taskId: string,
		event: SessionTransitionEvent,
	): (SessionTransitionResult & { summary: RuntimeTaskSessionSummary }) | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		const transition = reduceSessionTransition(entry, event);
		const timestamp = now();
		const hookMetadata = event.type === "provider.hook" ? event.metadata : undefined;
		const metadataMode = transition.hookMetadataMode ?? (hookMetadata ? "apply" : "preserve");
		const localForegroundInterrupt =
			event.type === "provider.hook" && (metadataMode === "apply" || transition.hookOrderingMode === "advance")
				? advanceLocalForegroundInterrupt(entry.localForegroundInterrupt, event, entry.resumeSessionId)
				: entry.localForegroundInterrupt;
		const localInterruptChanged = localForegroundInterrupt !== entry.localForegroundInterrupt;
		const foregroundCompletion = newForegroundCompletion(entry, event, transition, timestamp);
		const semanticSummary: RuntimeTaskSessionSummary = {
			...entry,
			...transition.patch,
			...(foregroundCompletion ? { foregroundCompletion } : {}),
			...(localInterruptChanged ? { localForegroundInterrupt } : {}),
		};
		const metadataForPatch =
			metadataMode === "apply"
				? hookMetadata
				: metadataMode === "identity_only" && hookMetadata?.sessionId
					? ({ sessionId: hookMetadata.sessionId } satisfies RuntimeHookMetadata)
					: undefined;
		const metadataPatch = metadataForPatch
			? buildHookMetadataPatch(taskId, semanticSummary, metadataForPatch, timestamp)
			: null;
		if (!transition.changed && !metadataPatch && !localInterruptChanged && !foregroundCompletion) {
			return { ...transition, summary: cloneSummary(entry) };
		}
		const updated = normalizeRuntimeTaskSessionSummary({
			...semanticSummary,
			...(metadataPatch ?? {}),
			updatedAt: timestamp,
		});
		// Reset hook activity timing when a reviewed task returns to running so
		// diagnostics reflect the current active turn, not the prior review stop.
		if (transition.changed && transition.patch.state === "running" && !metadataPatch?.lastHookAt) {
			updated.lastHookAt = timestamp;
		}
		this.entries.set(taskId, updated);
		this.emit(updated);
		return { ...transition, summary: cloneSummary(updated) };
	}

	recordProviderHookReceipt(
		taskId: string,
		observation: RuntimeTaskProviderHookOrderObservation | null,
	): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry || !observation || observation.sessionInstanceId !== entry.sessionInstanceId) {
			return entry ? cloneSummary(entry) : null;
		}
		const hasDelivery = entry.recentProviderHookDeliveryIds.includes(observation.deliveryId);
		const hasObservation = entry.recentProviderHookOrderObservations.some(
			(candidate) => candidate.deliveryId === observation.deliveryId,
		);
		if (hasDelivery && hasObservation) return cloneSummary(entry);

		const updated: RuntimeTaskSessionSummary = {
			...entry,
			lastProviderHookOccurredAt: Math.max(entry.lastProviderHookOccurredAt ?? 0, observation.occurredAt),
			recentProviderHookDeliveryIds: hasDelivery
				? entry.recentProviderHookDeliveryIds
				: [...entry.recentProviderHookDeliveryIds, observation.deliveryId].slice(
						-MAX_RECENT_PROVIDER_HOOK_DELIVERY_IDS,
					),
			recentProviderHookOrderObservations: hasObservation
				? entry.recentProviderHookOrderObservations
				: compactProviderHookOrderObservations(
						[...entry.recentProviderHookOrderObservations, observation],
						MAX_RECENT_PROVIDER_HOOK_ORDER_OBSERVATIONS,
					),
			updatedAt: now(),
		};
		this.entries.set(taskId, updated);
		this.emit(updated);
		return cloneSummary(updated);
	}

	// ── Domain mutations ──────────────────────────────────────────────────

	appendCompletedResponse(
		taskId: string,
		entry: { text: string; capturedAt: number },
	): RuntimeTaskSessionSummary | null {
		const sessionEntry = this.entries.get(taskId);
		if (!sessionEntry) {
			return null;
		}

		const text = boundCompletedReply(entry.text);

		const existing = sessionEntry.completedResponses;
		// A repeated reply (e.g. Pi's deferred Review restating the reply already
		// recorded while background subagents ran) would only evict real history.
		if (existing.at(-1)?.text === text) {
			return this.getSummary(taskId);
		}

		// Auto-assign sessionIndex from the highest existing index.
		const maxIndex = existing.reduce((max, e) => Math.max(max, e.sessionIndex), -1);
		const newEntry: CompletedAgentResponse = {
			text,
			capturedAt: entry.capturedAt,
			sessionIndex: maxIndex + 1,
		};

		let entries = [...existing, newEntry];

		// Retention: count limit first (max 5), then character cap (max 2000).
		// Always retain the first entry (index 0 in array) and the latest (just appended).
		if (entries.length > 5) {
			const first = entries[0] as (typeof entries)[number];
			const latest = entries[entries.length - 1] as (typeof entries)[number];
			// Drop oldest non-first entries until count <= 5.
			const middle = entries.slice(1, -1);
			const keep = 5 - 2; // slots for first + latest
			entries = [first, ...middle.slice(middle.length - keep), latest];
		}

		// Character cap: sum all text lengths, drop oldest non-first (excluding latest) until <= 2000.
		while (entries.length > 2) {
			const totalChars = entries.reduce((sum, e) => sum + e.text.length, 0);
			if (totalChars <= 2000) break;
			// Drop the second entry (oldest non-first, excluding latest which is last).
			entries.splice(1, 1);
		}

		const patch: Partial<RuntimeTaskSessionSummary> = {
			completedResponses: entries,
		};

		return this.update(taskId, patch);
	}

	// ── Bulk operations ───────────────────────────────────────────────────

	markAllInterrupted(activeTaskIds: string[], options?: SessionShutdownOptions): RuntimeTaskSessionSummary[] {
		const results: RuntimeTaskSessionSummary[] = [];
		for (const taskId of activeTaskIds) {
			const entry = this.entries.get(taskId);
			if (!entry) {
				continue;
			}
			// Runtime shutdown invalidates process ownership, not the semantic
			// handoff already shown to the user. Preserve Review/Needs Input/Error
			// meaning and persist whether a replacement runtime should restore the
			// interactive chat. Only work that was actually running becomes
			// interrupted.
			const preserveReviewState =
				entry.state === "awaiting_review" &&
				entry.reviewReason !== null &&
				entry.reviewReason !== "unconfirmed" &&
				!options?.forceInterruptedTaskIds?.has(taskId);
			// A stopping PTY isn't an open chat. Ignore its lingering PID, but
			// keep an existing handoff if shutdown itself is repeated.
			const startupRecoveryRequired = deriveStartupRecoveryPolicy(
				options?.stoppingTaskIds?.has(taskId) ? { ...entry, pid: null } : entry,
			).required;
			const updated = this.update(
				taskId,
				preserveReviewState
					? {
							pid: null,
							startupRecoveryRequired,
						}
					: {
							state: "awaiting_review",
							reviewReason: "interrupted",
							pid: null,
							latestHookActivity: null,
							outstandingInteraction: null,
							nativeWorkEvidence: null,
							stalledSince: null,
							startupRecoveryRequired: true,
						},
			);
			if (updated) {
				results.push(updated);
			}
		}
		return results;
	}

	// ── Recovery ──────────────────────────────────────────────────────────

	recoverStaleSession(taskId: string): RuntimeTaskSessionSummary | null {
		const entry = this.entries.get(taskId);
		if (!entry) {
			return null;
		}
		if (!isActiveState(entry.state)) {
			return cloneSummary(entry);
		}

		// Preserve agentId so the server can route to the correct agent type
		// when a task is restored from trash.
		return this.update(taskId, {
			state: "idle",
			sessionLaunchPath: null,
			pid: null,
			startedAt: null,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			lastProviderHookOccurredAt: null,
			recentProviderHookDeliveryIds: [],
			recentProviderHookOrderObservations: [],
			latestHookActivity: null,
			outstandingInteraction: null,
			nativeWorkEvidence: null,
			stalledSince: null,
		});
	}

	// ── Subscription ──────────────────────────────────────────────────────

	onChange(listener: SessionSummaryListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	// ── Internal ──────────────────────────────────────────────────────────

	private emit(summary: RuntimeTaskSessionSummary, change: SessionSummaryChange = { presentationOnly: false }): void {
		const snapshot = cloneSummary(summary);
		for (const listener of this.listeners) {
			listener(snapshot, change);
		}
	}
}
