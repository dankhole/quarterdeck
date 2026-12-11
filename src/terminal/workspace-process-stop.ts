import { createTaggedLogger } from "../core";
import { createRuntimeOwnedProcessShutdown, type OwnedProcessTreeEvidence } from "../server/owned-process-shutdown";
import type { PtySession } from "./pty-session";

export const WORKSPACE_PROCESS_STOP_TIMEOUT_MS = process.platform === "win32" ? 10_000 : 3_000;
const log = createTaggedLogger("workspace-process-stop");

type WorkspaceProcessStopResult = { outcome: "exited" } | { outcome: "timed_out" | "failed"; error: string };

export interface WorkspaceProcessStop {
	readonly sessionInstanceId: string;
	stop(timeoutMs: number): Promise<WorkspaceProcessStopResult>;
	getEvidence(): OwnedProcessTreeEvidence | null;
}

/** A root exit cannot discard the owned descendants captured for this exact launch. */
export function createWorkspaceProcessStop(session: PtySession, sessionInstanceId: string): WorkspaceProcessStop {
	const rootPid = session.pid;
	let incompleteResult: WorkspaceProcessStopResult = {
		outcome: "failed",
		error: "Could not confirm that the workspace terminal and its child processes stopped.",
	};
	const stopTree = createRuntimeOwnedProcessShutdown({
		getRootPids: () => [rootPid],
		verifyRoot: (root) => session.matchesOwnedProcessRoot(root.pid, root.creationIdentity),
		onUnconfirmed: (report) => {
			log.warn("workspace terminal process stop was not confirmed", { sessionInstanceId, ...report });
			incompleteResult =
				report.reason === "deadline"
					? {
							outcome: "timed_out",
							error: "The workspace terminal or its child processes did not exit before the timeout.",
						}
					: { outcome: "failed", error: "Could not verify all processes owned by this workspace terminal." };
		},
	});
	return {
		sessionInstanceId,
		async stop(timeoutMs) {
			const result = await stopTree(() => {}, timeoutMs);
			return result.status === "stopped" ? { outcome: "exited" } : incompleteResult;
		},
		getEvidence: stopTree.getEvidence,
	};
}
