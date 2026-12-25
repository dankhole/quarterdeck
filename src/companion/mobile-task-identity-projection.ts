import { isAbsolute } from "node:path";
import type { RuntimeBoardCard } from "../core/api/board.js";
import { areFileSystemPathsEqual } from "../core/path-comparison.js";
import { MOBILE_MAX_SNAPSHOT_BYTES, type MobileTask, mobileTaskRefSchema } from "./mobile-protocol.js";

type TaskIdentity = Pick<MobileTask, "branch" | "baseRef" | "shared">;

function displayRef(value: string | null | undefined): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	const parsed = mobileTaskRefSchema.safeParse(trimmed);
	return parsed.success ? parsed.data : undefined;
}

/** Desktop's persisted-card fallback only: no session launch location or live Git metadata. */
export function projectMobileTaskIdentity(
	card: Pick<RuntimeBoardCard, "branch" | "baseRef" | "useWorktree" | "workingDirectory">,
	projectPath: string,
): TaskIdentity {
	const branch = displayRef(card.branch);
	const baseRef = branch === undefined ? displayRef(card.baseRef) : undefined;
	const assignedPath = card.workingDirectory;
	const shared =
		card.useWorktree === false ||
		(assignedPath != null &&
			isAbsolute(assignedPath) &&
			isAbsolute(projectPath) &&
			!assignedPath.includes("\0") &&
			areFileSystemPathsEqual(assignedPath, projectPath));
	return {
		...(branch !== undefined ? { branch } : baseRef !== undefined ? { baseRef } : {}),
		...(shared ? { shared: true } : {}),
	};
}

/** Optional labels must not push otherwise usable rows, previews, or snapshots out of the frame. */
export function fitMobileTaskIdentityBudget<T extends { tasks: TaskIdentity[] }>(response: T): T {
	let bytes = Buffer.byteLength(JSON.stringify(response));
	for (let index = response.tasks.length - 1; index >= 0 && bytes > MOBILE_MAX_SNAPSHOT_BYTES; index--) {
		const task = response.tasks[index];
		if (!task || (task.branch === undefined && task.baseRef === undefined && task.shared === undefined)) continue;
		const before = Buffer.byteLength(JSON.stringify(task));
		delete task.branch;
		delete task.baseRef;
		delete task.shared;
		bytes -= before - Buffer.byteLength(JSON.stringify(task));
	}
	return response;
}
