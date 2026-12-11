import type { RuntimeAgentId } from "@/runtime/types";

/** Fixed display order: Needs input, Failed, Ready for review. */
export type InboxGroupId = "needs_input" | "failed" | "ready_for_review";

/**
 * Where opening a row goes. "terminal": the task's agent terminal (answer prompts or use
 * existing recovery actions). "review": the task's Git view when it has changes, otherwise
 * its agent terminal (the conversation).
 */
export type InboxOpenDestination = "terminal" | "review";

export interface InboxEntryExcerpt {
	label: "Latest reply" | "Original prompt";
	text: string;
}

/** A task currently needing attention, with exact identity for navigation. */
export interface InboxEntry {
	/** Collision-safe identity: createProjectTaskNotificationKey(projectId, taskId). */
	key: string;
	projectId: string;
	/** Display name of the owning project, shown on every row. */
	projectName: string;
	taskId: string;
	/** Exact board-card generation; navigation must not open a newer card reusing the ID. */
	taskCreatedAt: number;
	/** Display title; falls back to a prompt excerpt for untitled tasks. */
	title: string;
	agentId: RuntimeAgentId | null;
	group: InboxGroupId;
	/** Short plain-English reason the task is here, e.g. "Waiting for permission". */
	reason: string;
	reasonTone: "default" | "warning";
	/** Read-only excerpt from the latest reply or original task prompt. */
	excerpt: InboxEntryExcerpt | null;
	/** Epoch ms the current wait/failure/review began; rows sort oldest first. */
	waitingSince: number;
	/** Ready-for-review rows not yet marked Seen. Always true for Needs input and Failed. */
	unread: boolean;
	/** Identity of the reviewed agent turn (review rows only). */
	reviewMarker: string | null;
	/** The owning project's folder is unavailable; the row cannot be opened. */
	projectUnavailable: boolean;
	destination: InboxOpenDestination;
}

export interface InboxGroup {
	id: InboxGroupId;
	label: string;
	entries: readonly InboxEntry[];
}
