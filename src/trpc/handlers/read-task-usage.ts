import type {
	CodexAccountQuota,
	PiTaskUsage,
	RuntimeTaskUsageRequest,
	RuntimeTaskUsageResponse,
} from "../../core/api/task-usage";
import type { TerminalSessionManager } from "../../terminal";
import type { NativeTaskSessionProcessIdentity } from "../../terminal/session-manager-types";
import type { RuntimeTrpcProjectScope } from "../app-router-context";

interface TaskUsageDependencies {
	getTerminalManager: (projectId: string) =>
		| (Pick<TerminalSessionManager, "getTaskSessionProcessIdentity"> & {
				store: Pick<TerminalSessionManager["store"], "getSummary">;
		  })
		| null;
	readPi: (identity: { projectId: string; taskId: string; sessionInstanceId: string }) => PiTaskUsage;
	readCodex: (identity: NativeTaskSessionProcessIdentity, launchPath: string) => Promise<CodexAccountQuota>;
}

export async function handleReadTaskUsage(
	scope: RuntimeTrpcProjectScope,
	input: RuntimeTaskUsageRequest,
	deps: TaskUsageDependencies,
): Promise<RuntimeTaskUsageResponse> {
	const { projectId } = scope;
	const { taskId, sessionInstanceId } = input;
	const manager = deps.getTerminalManager(projectId);
	const summary = manager?.store.getSummary(taskId);
	if (!manager || !summary || summary.sessionInstanceId !== sessionInstanceId) return { agent: null };
	if (summary.agentId === "claude") return { agent: "claude" };
	const process = manager.getTaskSessionProcessIdentity(taskId);
	if (summary.agentId === "pi") {
		if (process?.agentId !== "pi" || process.sessionInstanceId !== sessionInstanceId) {
			return { agent: "pi", context: null, tokens: null, observedAt: null };
		}
		return deps.readPi({ projectId, taskId, sessionInstanceId });
	}
	if (summary.agentId !== "codex") return { agent: null };
	if (input.includeCodexQuota !== true) return { agent: "codex", quota: null };
	const unavailable: CodexAccountQuota = { state: "unavailable", observedAt: null, windows: [] };
	if (
		process?.agentId !== "codex" ||
		process.sessionInstanceId !== sessionInstanceId ||
		!process.binary ||
		!summary.sessionLaunchPath
	) {
		return { agent: "codex", quota: unavailable };
	}
	let quota: CodexAccountQuota;
	try {
		quota = await deps.readCodex(process, summary.sessionLaunchPath);
	} catch {
		// Provider output (including account details) never enters the renderer or diagnostics.
		quota = unavailable;
	}
	const current = manager.getTaskSessionProcessIdentity(taskId);
	if (
		deps.getTerminalManager(projectId) !== manager ||
		manager.store.getSummary(taskId)?.sessionInstanceId !== sessionInstanceId ||
		current?.agentId !== "codex" ||
		current.sessionInstanceId !== sessionInstanceId ||
		current.pid !== process.pid
	) {
		return { agent: null };
	}
	return { agent: "codex", quota };
}
