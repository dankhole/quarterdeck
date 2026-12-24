import { useSyncExternalStore } from "react";
import type { RuntimeProjectNotificationStateMap } from "@/runtime/runtime-notification-projects";
import type {
	RuntimeAgentId,
	RuntimeProjectStateResponse,
	RuntimeProjectSummary,
	RuntimeTaskLifecycleCommand,
	RuntimeTaskLifecycleResult,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import { findCardSelection } from "@/state/board-state";
import { truncateTaskPromptLabel } from "@/utils/task-prompt";

export interface StartingActivityTask {
	projectId: string;
	taskId: string;
	taskCreatedAt: number;
	title: string;
	agentId: RuntimeAgentId | null;
	useWorktree?: boolean;
	acceptedBoardRevision: number;
	operationId: string;
}

export interface StartingActivityProjection {
	isRuntimeDisconnected: boolean;
	projects: readonly Pick<RuntimeProjectSummary, "id" | "availability">[];
	notificationProjects: RuntimeProjectNotificationStateMap;
	hasVisibleSession: (projectId: string, taskId: string, taskCreatedAt: number) => boolean;
	authoritativeProject?: { projectId: string; state: RuntimeProjectStateResponse } | null;
}

export interface StartingActivityObservation {
	/** Retired by the authoritative projection, disconnect, supersession, or expiry. */
	readonly signal: AbortSignal;
	/** True when enough is known to stop the background status lookup. */
	observe: (result: RuntimeTaskLifecycleResult | null) => boolean;
	finish: (result?: RuntimeTaskLifecycleResult) => void;
}

interface ObservationEntry {
	projectId: string;
	taskId: string;
	taskCreatedAt: number;
	operationId: string;
	controller: AbortController;
	row?: StartingActivityTask;
	timer?: ReturnType<typeof setTimeout>;
	verifiedSuccess: boolean;
}

// Setup scripts alone can take up to ten minutes. This is a presentation cap,
// not a deadline for the runtime operation. The much shorter terminal grace is
// only for a verified launch whose notification has not reached this window yet.
const PENDING_CAP_MS = 15 * 60_000;
const SUCCESS_GRACE_MS = 5_000;
const emptySnapshot: readonly StartingActivityTask[] = [];
const listeners = new Set<() => void>();
const entries = new Map<string, ObservationEntry>();
let snapshot = emptySnapshot;
let projection: StartingActivityProjection | undefined;

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

const getSnapshot = () => snapshot;
const getServerSnapshot = () => emptySnapshot;

export function useStartingActivityTasks(): readonly StartingActivityTask[] {
	return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

function publish() {
	const next = [...entries.values()].flatMap(({ row }) => (row ? [row] : []));
	if (next.length === snapshot.length && next.every((row, index) => row === snapshot[index])) return;
	snapshot = next.length ? next : emptySnapshot;
	for (const listener of listeners) listener();
}

function retire(key: string, entry: ObservationEntry) {
	if (entries.get(key) !== entry) return;
	entries.delete(key);
	clearTimeout(entry.timer);
	entry.controller.abort();
	if (entry.row) publish();
}

function matchesTask(entry: ObservationEntry, summary: RuntimeTaskSessionSummary | null | undefined) {
	return summary?.taskId === entry.taskId && summary.taskCreatedAt === entry.taskCreatedAt;
}

function verifyLaunch(entry: ObservationEntry, summary: RuntimeTaskSessionSummary | null | undefined) {
	return matchesTask(entry, summary) && summary?.launchOperationId === entry.operationId && summary.startedAt != null;
}

function isRetiredByProjection(entry: ObservationEntry, update: StartingActivityProjection | undefined): boolean {
	if (!update) return false;
	if (
		update.isRuntimeDisconnected ||
		!update.projects.some(
			(project) => project.id === entry.projectId && project.availability?.status !== "unavailable",
		)
	) {
		return true;
	}
	const notifications = Object.hasOwn(update.notificationProjects, entry.projectId)
		? update.notificationProjects[entry.projectId]
		: undefined;
	const summary = notifications?.sessions[entry.taskId];
	// The exact launched session (including launch failure), or a replacement for
	// this exact card, owns the row even if it reached the stream before the receipt.
	if (
		matchesTask(entry, summary) &&
		(summary?.launchOperationId || summary?.startedAt != null) &&
		update.hasVisibleSession(entry.projectId, entry.taskId, entry.taskCreatedAt)
	)
		return true;

	const card = notifications?.cards?.[entry.taskId];
	if (card?.createdAt === entry.taskCreatedAt && card.columnId === "trash") return true;

	// Cross-project notifications are session-backed and do not carry a board
	// revision. A project switch can drop a still-starting card from that map.
	// Only sufficiently new authoritative board state can prove withdrawal by omission.
	const authoritative = update.authoritativeProject;
	if (authoritative?.projectId === entry.projectId) {
		if (authoritative.state.availability?.status === "unavailable") return true;
		if (!entry.row || authoritative.state.revision < entry.row.acceptedBoardRevision) return false;
		const selection = findCardSelection(authoritative.state.board, entry.taskId);
		if (selection?.card.createdAt !== entry.taskCreatedAt || selection.column.id === "trash") return true;
		if (selection.column.id !== "in_progress" && !matchesTask(entry, authoritative.state.sessions[entry.taskId])) {
			return true;
		}
	}
	return false;
}

/** Reconcile from the already-subscribed Activity inputs, never by refreshing a board. */
export function reconcileStartingActivityTasks(update: StartingActivityProjection): void {
	projection = update;
	for (const [key, entry] of entries) {
		if (isRetiredByProjection(entry, update)) retire(key, entry);
	}
}

export function observeCreateAndStartActivity(
	projectId: string,
	command: Extract<RuntimeTaskLifecycleCommand, { kind: "create_and_start" }>,
): StartingActivityObservation {
	const { taskId, createdAt: taskCreatedAt } = command.task;
	const { operationId } = command;
	const key = JSON.stringify([projectId, taskId]);
	const previous = entries.get(key);
	if (previous) retire(key, previous);
	const entry: ObservationEntry = {
		projectId,
		taskId,
		taskCreatedAt,
		operationId,
		controller: new AbortController(),
		verifiedSuccess: false,
	};
	entries.set(key, entry);
	entry.timer = setTimeout(() => retire(key, entry), PENDING_CAP_MS);
	if (isRetiredByProjection(entry, projection)) retire(key, entry);

	function matchesOperation({ operation }: RuntimeTaskLifecycleResult): boolean {
		return (
			operation.kind === command.kind &&
			operation.projectId === projectId &&
			operation.taskId === taskId &&
			operation.taskCreatedAt === taskCreatedAt &&
			operation.operationId === operationId
		);
	}

	function isVerifiedSuccess({ operation, ok, summary, state }: RuntimeTaskLifecycleResult): boolean {
		return (
			ok &&
			(operation.status === "completed" || operation.status === "completed_with_warning") &&
			(verifyLaunch(entry, summary) || verifyLaunch(entry, state.sessions[taskId]))
		);
	}

	function observe(result: RuntimeTaskLifecycleResult | null): boolean {
		if (entries.get(key) !== entry || entry.verifiedSuccess) return true;
		if (!result || !matchesOperation(result)) return false;
		const { operation, state } = result;
		const pending = operation.status === "pending" && operation.phase !== "compensating";
		const successful = isVerifiedSuccess(result);
		if (!pending && !successful) {
			retire(key, entry);
			return true;
		}
		const acceptedBoardRevision = operation.acceptedBoardRevision;
		if (
			operation.launchOperationId !== operationId ||
			operation.targetColumnId !== "in_progress" ||
			acceptedBoardRevision === null ||
			state.revision < acceptedBoardRevision
		) {
			return false;
		}
		const selection = findCardSelection(state.board, taskId);
		if (
			state.availability?.status === "unavailable" ||
			selection?.card.createdAt !== taskCreatedAt ||
			selection.column.id === "trash" ||
			(pending && selection.column.id !== "in_progress")
		) {
			retire(key, entry);
			return true;
		}
		const { card } = selection;
		const row = entry.row ?? {
			projectId,
			taskId,
			taskCreatedAt,
			operationId,
			acceptedBoardRevision,
			title: card.title?.trim() || truncateTaskPromptLabel(card.prompt) || "Untitled task",
			agentId: card.agentId ?? null,
			useWorktree: card.useWorktree,
		};
		const wasVisible = !!entry.row;
		entry.row = row;
		if (isRetiredByProjection(entry, projection)) {
			retire(key, entry);
			return true;
		}
		if (successful) {
			entry.verifiedSuccess = true;
			clearTimeout(entry.timer);
			entry.timer = setTimeout(() => retire(key, entry), SUCCESS_GRACE_MS);
		}
		if (!wasVisible) publish();
		return true;
	}

	return {
		signal: entry.controller.signal,
		observe,
		finish(result) {
			if (result && matchesOperation(result) && isVerifiedSuccess(result)) {
				observe(result);
				if (entry.verifiedSuccess) return;
			}
			retire(key, entry);
		},
	};
}
