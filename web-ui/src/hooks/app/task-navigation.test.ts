// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { BoardCard } from "@/types";
import {
	pickNextWaitingAgent,
	resolveTaskNavigationTarget,
	resolveTaskReviewDestination,
	type TaskNavigationContext,
} from "./task-navigation";

const card: BoardCard = { id: "task", title: null, prompt: "Prompt", baseRef: "main", createdAt: 1, updatedAt: 1 };
const target = { projectId: "second", taskId: card.id, taskCreatedAt: card.createdAt, destination: "review" as const };
const context: TaskNavigationContext = {
	enabled: true,
	taskDraftCount: 0,
	projects: [{ id: "first" }, { id: "second", folderOnly: true }],
	currentProjectId: "second",
	navigationProjectId: "second",
	boardProjectId: "second",
	isProjectSwitching: false,
	board: { columns: [{ id: "review", title: "Review", cards: [card] }] },
};

describe("resolveTaskNavigationTarget", () => {
	it("checks connection and drafts before starting a project switch", () => {
		expect(resolveTaskNavigationTarget(target, { ...context, enabled: false })).toEqual({ kind: "refuse" });
		expect(resolveTaskNavigationTarget(target, { ...context, taskDraftCount: 1, currentProjectId: "first" })).toEqual(
			{ kind: "refuse", message: "Save or cancel your task draft before opening this task." },
		);
	});

	it("won't open removed or unavailable projects", () => {
		for (const projects of [
			[],
			[{ id: "second", availability: { status: "unavailable", reason: "missing" } }],
		] satisfies TaskNavigationContext["projects"][]) {
			expect(resolveTaskNavigationTarget(target, { ...context, projects })).toEqual({
				kind: "refuse",
				message: "That project is no longer available",
			});
			expect(resolveTaskNavigationTarget(target, { ...context, projects }, "notification")).toEqual({
				kind: "board",
			});
		}
	});

	it("requests the correct project and waits for its board before inspecting its task", () => {
		const other = { ...context, currentProjectId: "first", navigationProjectId: "first", boardProjectId: "first" };
		expect(resolveTaskNavigationTarget(target, other)).toEqual({ kind: "project", projectId: "second" });
		expect(
			resolveTaskNavigationTarget(target, { ...other, navigationProjectId: "second", isProjectSwitching: true }),
		).toEqual({ kind: "wait" });
		expect(resolveTaskNavigationTarget(target, { ...context, boardProjectId: "first" })).toEqual({ kind: "wait" });
		expect(resolveTaskNavigationTarget(target, context)).toEqual({ kind: "task", card, folderOnly: true });
	});

	it("rejects missing, replaced, and trashed tasks on the hydrated board", () => {
		const refused = { kind: "refuse", message: "That task is no longer available" };
		const missing = { ...context, board: { columns: [] } };
		const trash = {
			...context,
			board: { columns: [{ id: "trash" as const, title: "Trash", cards: [card] }] },
		};
		expect(resolveTaskNavigationTarget({ ...target, taskCreatedAt: 0 }, context)).toEqual(refused);
		for (const invalid of [missing, trash]) {
			expect(resolveTaskNavigationTarget(target, invalid)).toEqual(refused);
			expect(resolveTaskNavigationTarget(target, invalid, "notification")).toEqual({ kind: "board" });
		}
	});

	it("accepts legacy desktop notifications without task timestamps and retains project-only navigation", () => {
		expect(
			resolveTaskNavigationTarget(
				{ projectId: "second", taskId: card.id, destination: "terminal" },
				context,
				"notification",
			),
		).toMatchObject({ kind: "task" });
		expect(resolveTaskNavigationTarget({ ...target, taskId: null }, context, "notification")).toEqual({
			kind: "board",
		});
	});
});

describe("pickNextWaitingAgent", () => {
	function entry(taskId: string, projectUnavailable = false) {
		return { projectId: "project", taskId, taskCreatedAt: 1, projectUnavailable };
	}

	it("takes the oldest available wait other than the currently open task", () => {
		const [first, second, third] = [entry("first"), entry("second"), entry("third")];
		const entries = [entry("unavailable", true), first, second, third];
		expect(pickNextWaitingAgent(entries, null)).toBe(first);
		expect(pickNextWaitingAgent(entries, first)).toBe(second);
		expect(pickNextWaitingAgent(entries, second)).toBe(first);
		expect(pickNextWaitingAgent(entries, third)).toBe(first);
		expect(pickNextWaitingAgent(entries.slice(0, 2), first)).toBeNull();
		// A recycled ID or a matching ID in a different project is not the open task.
		expect(pickNextWaitingAgent(entries, { ...first, taskCreatedAt: 2 })).toBe(first);
		expect(pickNextWaitingAgent(entries, { ...first, projectId: "other" })).toBe(first);
	});
});

describe("resolveTaskReviewDestination", () => {
	it("prefers Uncommitted, then Compare, then Terminal", () => {
		expect(resolveTaskReviewDestination({ changedFiles: 3, hasUnmergedChanges: true }, false)).toBe("uncommitted");
		expect(resolveTaskReviewDestination({ changedFiles: 0, hasUnmergedChanges: true }, false)).toBe("compare");
		expect(resolveTaskReviewDestination({ changedFiles: 0, hasUnmergedChanges: false }, false)).toBe("terminal");
	});

	it("waits for useful information only until the deadline", () => {
		expect(resolveTaskReviewDestination(null, false)).toBe("wait");
		expect(resolveTaskReviewDestination(null, true)).toBe("terminal");
		expect(resolveTaskReviewDestination({ changedFiles: null, hasUnmergedChanges: true }, false)).toBe("wait");
		expect(resolveTaskReviewDestination({ changedFiles: null, hasUnmergedChanges: true }, true)).toBe("compare");
	});
});
