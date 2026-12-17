import { createHash } from "node:crypto";
import {
	areFileSystemPathsEqual,
	getRuntimeDetailTerminalTaskId,
	getRuntimeTaskWorkspaceTerminalId,
	getRuntimeTerminalResourceTaskId,
	getTaskWorkspaceCommandDigestInput,
	type IRuntimeConfigProvider,
	isRuntimeManualTerminalTaskId,
	parseShellSessionStartRequest,
	RUNTIME_HOME_TERMINAL_TASK_ID,
	type RuntimeProjectShortcut,
	type RuntimeShellSessionStartRequest,
	type TaskResourceOperationRunner,
} from "../../core";
import {
	assertManualTerminalIdsUnoccupied,
	assertTaskWorkspaceCheckoutUnchanged,
	loadTaskWorkspaceCheckout,
	resolveTaskWorkspaceLaunchPath,
} from "../../server/task-workspace-checkout";
import { prepareTaskWorkspacePreview } from "../../server/task-workspace-preview";
import type { ProjectBoardCommandService } from "../../state/project-board-command-service";
import type { TerminalSessionManager } from "../../terminal";
import type { RuntimeTrpcProjectScope } from "../app-router-context";

export interface StartShellSessionDeps {
	getScopedTerminalManager: (scope: RuntimeTrpcProjectScope) => Promise<TerminalSessionManager>;
	resolveInteractiveShellCommand: () => { binary: string; args: string[] };
	taskResourceOperations: TaskResourceOperationRunner;
	config?: Pick<IRuntimeConfigProvider, "loadScopedRuntimeConfig">;
	assignPreparedTaskWorktree?: ProjectBoardCommandService["assignPreparedTaskWorktree"];
}

async function startWorkspaceTerminal(
	projectScope: RuntimeTrpcProjectScope,
	body: RuntimeShellSessionStartRequest,
	projectTaskId: string,
	deps: StartShellSessionDeps,
) {
	const { workspace } = body;
	if (body.expectedExitedSessionInstanceId) throw new Error("Task terminals do not restart automatically.");
	const generation = workspace?.taskCreatedAt ?? body.taskCreatedAt;
	if (generation === undefined) throw new Error("Starting a task terminal requires the current task generation.");
	const checkout = await loadTaskWorkspaceCheckout(projectScope, projectTaskId, body.taskId, generation);
	const manager = await deps.getScopedTerminalManager(projectScope);
	const shell = deps.resolveInteractiveShellCommand();
	const previous = manager.store.getSummary(body.taskId);
	if (previous?.pid != null) {
		if (previous.taskCreatedAt !== checkout.card.createdAt || previous.agentId !== null) {
			throw new Error("A different task generation still owns this terminal.");
		}
		if (previous.state === "running") {
			return { ok: true, summary: previous, shellBinary: shell.binary, hadExistingSession: true };
		}
	}
	let shortcut: RuntimeProjectShortcut | undefined;
	if (workspace?.kind === "command") {
		const config = await deps.config?.loadScopedRuntimeConfig(projectScope);
		shortcut = config?.shortcuts.find((candidate) => candidate.id === workspace.tabId);
		if (!shortcut?.command.trim()) throw new Error("This saved command is no longer configured for the project.");
		if (
			workspace.expectedCommandDigest !== undefined &&
			workspace.expectedCommandDigest !==
				createHash("sha256").update(getTaskWorkspaceCommandDigestInput(shortcut)).digest("hex")
		) {
			throw new Error("This saved command changed. Reopen the Run or Test menu and choose it again.");
		}
	}
	const cwd = await resolveTaskWorkspaceLaunchPath(projectScope.projectPath, checkout);
	const preview = shortcut?.preview ? await prepareTaskWorkspacePreview(shortcut.preview) : undefined;
	const observedBranch = await assertTaskWorkspaceCheckoutUnchanged(projectScope, body.taskId, checkout, cwd);
	if (!checkout.card.workingDirectory && !areFileSystemPathsEqual(cwd, projectScope.projectPath)) {
		await deps.assignPreparedTaskWorktree?.(projectScope, {
			taskId: projectTaskId,
			taskCreatedAt: checkout.card.createdAt,
			baseRef: checkout.card.baseRef,
			branch: checkout.card.branch,
			observedBranch,
			path: cwd,
		});
	}
	const summary = await manager.startShellSession({
		taskId: body.taskId,
		taskCreatedAt: checkout.card.createdAt,
		cwd,
		cols: body.cols,
		rows: body.rows,
		binary: shell.binary,
		args: shortcut ? ["-c", shortcut.command] : shell.args,
		...(shortcut && process.platform === "win32"
			? { windowsCommandLine: `/d /s /c "${shortcut.command}"`, args: [] }
			: {}),
		...(preview ? { env: preview.env, workspacePreview: preview.preview } : {}),
	});
	const hadExistingSession =
		summary.pid !== null &&
		Boolean(summary.sessionInstanceId) &&
		summary.sessionInstanceId === previous?.sessionInstanceId;
	return { ok: true, summary, hadExistingSession, shellBinary: shell.binary };
}

export async function handleStartShellSession(
	projectScope: RuntimeTrpcProjectScope,
	input: unknown,
	deps: StartShellSessionDeps,
) {
	try {
		const body = parseShellSessionStartRequest(input);
		const { projectTaskId, workspace } = body;
		if (projectTaskId && isRuntimeManualTerminalTaskId(projectTaskId)) {
			throw new Error("A terminal identity is not a project task.");
		}
		const expectedTaskId = projectTaskId
			? workspace
				? getRuntimeTaskWorkspaceTerminalId(projectTaskId, workspace.kind, workspace.tabId)
				: getRuntimeDetailTerminalTaskId(projectTaskId)
			: workspace
				? null
				: RUNTIME_HOME_TERMINAL_TASK_ID;
		if (body.taskId !== expectedTaskId) {
			throw new Error("Shell session identity does not match its workspace.");
		}
		const startShell = async () => {
			if (projectTaskId) return await startWorkspaceTerminal(projectScope, body, projectTaskId, deps);
			await assertManualTerminalIdsUnoccupied(projectScope.projectId, [body.taskId]);
			const terminalManager = await deps.getScopedTerminalManager(projectScope);
			const shell = deps.resolveInteractiveShellCommand();
			const previousSummary = terminalManager.store.getSummary(body.taskId);
			const summary = await terminalManager.startShellSession({
				taskId: body.taskId,
				expectedExitedSessionInstanceId: body.expectedExitedSessionInstanceId,
				cwd: projectScope.projectPath,
				cols: body.cols,
				rows: body.rows,
				binary: shell.binary,
				args: shell.args,
			});
			const hadExistingSession = Boolean(
				previousSummary?.agentId === null &&
					previousSummary.state === "running" &&
					previousSummary.pid !== null &&
					typeof previousSummary.sessionInstanceId === "string" &&
					previousSummary.sessionInstanceId.length > 0 &&
					previousSummary.sessionInstanceId === summary.sessionInstanceId &&
					previousSummary.pid === summary.pid &&
					summary.state === "running",
			);
			return { ok: true, summary, shellBinary: shell.binary, hadExistingSession };
		};
		return await deps.taskResourceOperations.run(
			projectScope.projectId,
			getRuntimeTerminalResourceTaskId(body.taskId),
			startShell,
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			hadExistingSession: false,
			summary: null,
			shellBinary: null,
			error: message,
		};
	}
}
