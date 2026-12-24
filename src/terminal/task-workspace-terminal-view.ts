import type { TerminalSessionService } from "./terminal-session-service";

/** Terminal IDs can be reused for a new card. A viewer may only see or affect its own card generation. */
export function createTaskWorkspaceTerminalView(
	manager: TerminalSessionService,
	taskId: string,
	taskCreatedAt: number,
	allowUnstarted: boolean,
): TerminalSessionService | null {
	const isCurrent = () => {
		const current = manager.getTaskCreatedAt?.(taskId);
		return current === taskCreatedAt || (allowUnstarted && current === undefined);
	};
	if (!isCurrent()) return null;
	return {
		attach: (_id, listener) =>
			isCurrent()
				? manager.attach(taskId, {
						...(listener.onState
							? {
									onState: (summary) => {
										if (summary.taskCreatedAt === taskCreatedAt) listener.onState?.(summary);
									},
								}
							: {}),
						...(listener.onOutput
							? {
									onOutput: (chunk, cursor) => {
										if (isCurrent()) listener.onOutput?.(chunk, cursor);
									},
								}
							: {}),
						...(listener.onExit
							? {
									onExit: (code) => {
										if (isCurrent()) listener.onExit?.(code);
									},
								}
							: {}),
					})
				: null,
		getRestoreSnapshot: async () => {
			if (!isCurrent()) return null;
			const snapshot = await manager.getRestoreSnapshot(taskId);
			return isCurrent() ? snapshot : null;
		},
		recoverStaleSession: () => (isCurrent() ? manager.recoverStaleSession(taskId) : null),
		writeInput: (_id, data, options) => (isCurrent() ? manager.writeInput(taskId, data, options) : null),
		resize: (_id, ...args) => isCurrent() && manager.resize(taskId, ...args),
		pauseOutput: () => isCurrent() && manager.pauseOutput(taskId),
		resumeOutput: () => isCurrent() && manager.resumeOutput(taskId),
		stopTaskSession: () => null, // workspace Stop is a separate, exact-instance tRPC operation
	};
}
