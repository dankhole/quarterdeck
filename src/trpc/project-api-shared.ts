import { randomUUID } from "node:crypto";
import type {
	IProjectDataProvider,
	IRuntimeBroadcaster,
	ITerminalManagerProvider,
	RuntimeGitCheckoutResponse,
	RuntimeGitDiscardResponse,
	RuntimeGitMergeResponse,
	RuntimeWorkdirChangesMode,
	TaskResourceOperationRunner,
} from "../core";
import {
	areFileSystemPathsEqual,
	createTaggedLogger,
	deriveTaskIndicatorState,
	normalizeDiagnosticErrorClass,
} from "../core";
import { sessionSummaryMatchesTask } from "../core/api/task-indicators";
import type { RuntimeDiagnostics } from "../diagnostics";
import type { ProjectBoardCommandService } from "../state";
import { loadProjectState } from "../state";
import { isMissingTaskWorktreeError, resolveTaskWorkingDirectory } from "../workdir";
import type { RuntimeTrpcContext } from "./app-router-context";
import { applyRuntimeMutationEffects } from "./runtime-mutation-effects";

const log = createTaggedLogger("project-api-effects");
export const GIT_DIAGNOSTIC_SLOW_MS = 2_000;

// ── Dependencies ────────────────────────────────────────────────────────────────

export interface CreateProjectApiDependencies {
	terminals: ITerminalManagerProvider;
	broadcaster: Pick<
		IRuntimeBroadcaster,
		| "broadcastRuntimeProjectStateUpdated"
		| "broadcastRuntimeProjectNotificationsUpdated"
		| "broadcastRuntimeProjectsUpdated"
		| "broadcastTaskTitleUpdated"
		| "setFocusedTask"
		| "setDocumentVisible"
		| "requestTaskRefresh"
		| "requestHomeRefresh"
	>;
	data: Pick<IProjectDataProvider, "buildProjectStateSnapshot">;
	boardCommands?: ProjectBoardCommandService;
	taskTitles?: { regenerate: RuntimeTrpcContext["projectApi"]["regenerateTaskTitle"] };
	diagnostics?: RuntimeDiagnostics;
	taskResourceOperations: TaskResourceOperationRunner;
}

// ── Shared context ──────────────────────────────────────────────────────────────

export interface ProjectApiContext {
	deps: CreateProjectApiDependencies;
	applyEffects: (effects: Parameters<typeof applyRuntimeMutationEffects>[1]) => void;
}

export function createProjectApiContext(deps: CreateProjectApiDependencies): ProjectApiContext {
	const applyEffects = (effects: Parameters<typeof applyRuntimeMutationEffects>[1]) => {
		void applyRuntimeMutationEffects(deps.broadcaster, effects).catch((error) => {
			log.error("Failed to deliver project mutation effects", {
				error: errorMessage(error),
				effectTypes: effects.map((effect) => effect.type),
			});
		});
	};

	return { deps, applyEffects };
}

function diagnosticOperationOutcome(result: unknown): "succeeded" | "conflict" | "rejected" | "completed" {
	if (typeof result !== "object" || result === null || !("ok" in result) || typeof result.ok !== "boolean") {
		return "completed";
	}
	if ("pushOk" in result && result.pushOk === false) return "rejected";
	if (result.ok) return "succeeded";
	if ("conflictState" in result && result.conflictState !== null && result.conflictState !== undefined)
		return "conflict";
	if ("conflicted" in result && result.conflicted === true) return "conflict";
	return "rejected";
}

export async function observeProjectOperation<T>(
	ctx: ProjectApiContext,
	projectScope: { projectId: string },
	operation: string,
	options: { taskId?: string | null },
	perform: () => Promise<T>,
): Promise<T> {
	const operationId = randomUUID();
	const context = {
		projectId: projectScope.projectId,
		...(options.taskId ? { taskId: options.taskId } : {}),
		operationId,
	};
	const startedAt = Date.now();
	ctx.deps.diagnostics?.recordEvent("git.operation_started", { operation }, context, { essential: false });
	try {
		const result = await perform();
		const outcome = diagnosticOperationOutcome(result);
		const durationMs = Date.now() - startedAt;
		const abnormal = outcome === "rejected" || outcome === "conflict";
		const slow = durationMs >= GIT_DIAGNOSTIC_SLOW_MS;
		ctx.deps.diagnostics?.recordEvent(
			slow && !abnormal ? "git.operation_slow" : "git.operation_completed",
			{ operation, outcome, durationMs },
			context,
			{ level: abnormal || slow ? "warn" : "info", essential: abnormal || slow },
		);
		return result;
	} catch (error) {
		ctx.deps.diagnostics?.recordEvent(
			"git.operation_failed",
			{
				operation,
				durationMs: Date.now() - startedAt,
				errorClass: error instanceof Error ? normalizeDiagnosticErrorClass(error.name) : "UnknownError",
			},
			context,
			{ level: "error", essential: true },
		);
		throw error;
	}
}

// ── Constants ───────────────────────────────────────────────────────────────────

export const EMPTY_GIT_SUMMARY = {
	currentBranch: null,
	upstreamBranch: null,
	changedFiles: 0,
	additions: 0,
	deletions: 0,
	aheadCount: 0,
	behindCount: 0,
} as const;

// ── Helpers ─────────────────────────────────────────────────────────────────────

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function isProjectCheckoutCwd(projectPath: string, cwd: string): boolean {
	return areFileSystemPathsEqual(cwd, projectPath);
}

export async function resolveWorkingDir(
	projectPath: string,
	taskScope: { taskId: string; baseRef: string } | null,
): Promise<string> {
	if (!taskScope) return projectPath;
	return await resolveTaskWorkingDirectory({ projectPath, ...taskScope });
}

export async function tryResolveTaskCwd(projectPath: string, taskId: string, baseRef: string): Promise<string | null> {
	try {
		return await resolveTaskWorkingDirectory({ projectPath, taskId, baseRef });
	} catch (error) {
		if (isMissingTaskWorktreeError(error)) return null;
		throw error;
	}
}

export async function hasActiveSharedCheckoutTask(projectPath: string): Promise<boolean> {
	const state = await loadProjectState(projectPath);
	const activeColumnIds = new Set(["in_progress", "review"]);
	return state.board.columns
		.filter((col) => activeColumnIds.has(col.id))
		.some((col) =>
			col.cards.some((card) => {
				if (card.workingDirectory) return isProjectCheckoutCwd(projectPath, card.workingDirectory);
				const session = state.sessions?.[card.id];
				if (session && sessionSummaryMatchesTask(card, session) && session.sessionLaunchPath) {
					return isProjectCheckoutCwd(projectPath, session.sessionLaunchPath);
				}
				return col.id === "in_progress" && card.useWorktree === false;
			}),
		);
}

export async function hasSharedCheckoutBranchSwitchBlocker(
	projectScope: { projectId: string; projectPath: string },
	terminals: ITerminalManagerProvider,
): Promise<boolean> {
	const state = await loadProjectState(projectScope.projectPath);
	const manager = terminals.getTerminalManagerForProject(projectScope.projectId);
	return state.board.columns.some((column) =>
		column.cards.some((card) => {
			const assignedSharedCheckout = card.workingDirectory
				? isProjectCheckoutCwd(projectScope.projectPath, card.workingDirectory)
				: card.useWorktree === false;
			if (
				manager?.listTaskWorkspaceTerminalIds?.(card.id).some((terminalId) => {
					if (!manager.hasTaskSessionLifecycleActivity(terminalId)) return false;
					const terminal = manager.store.getSummary(terminalId);
					return terminal?.sessionLaunchPath
						? isProjectCheckoutCwd(projectScope.projectPath, terminal.sessionLaunchPath)
						: assignedSharedCheckout;
				})
			)
				return true;
			const candidate = manager?.store.getSummary(card.id);
			const summary = candidate && sessionSummaryMatchesTask(card, candidate) ? candidate : null;
			if (summary) {
				const indicator = deriveTaskIndicatorState(summary);
				const protectsExecution =
					indicator.publicStatus === "running" ||
					indicator.needsInput ||
					indicator.kind === "response_pending" ||
					(indicator.kind === "unconfirmed" && summary.pid !== null);
				// During active execution, protect the actual launch checkout even if
				// durable card placement or assigned-path metadata has not caught up.
				const executionSharedCheckout = summary.sessionLaunchPath
					? isProjectCheckoutCwd(projectScope.projectPath, summary.sessionLaunchPath)
					: assignedSharedCheckout;
				if (protectsExecution && executionSharedCheckout) return true;
			}
			return (
				assignedSharedCheckout &&
				(column.id === "in_progress" ||
					summary?.startupRecoveryRequired === true ||
					manager?.hasPendingTaskSessionLaunch(card.id) === true)
			);
		}),
	);
}

// ── Input normalization ─────────────────────────────────────────────────────────

export function normalizeOptionalTaskScopeInput(
	input: { taskId: string; baseRef: string } | null,
): { taskId: string; baseRef: string } | null {
	if (!input) return null;
	const taskId = input.taskId.trim();
	const baseRef = input.baseRef.trim();
	if (!taskId) {
		throw new Error("taskScope query parameter requires taskId.");
	}
	return { taskId, baseRef };
}

export function normalizeRequiredTaskScopeInput(input: {
	taskId: string | null;
	baseRef?: string;
	mode?: RuntimeWorkdirChangesMode;
}): {
	taskId: string;
	baseRef: string;
	mode: RuntimeWorkdirChangesMode;
} {
	const taskId = (input.taskId ?? "").trim();
	const baseRef = (input.baseRef ?? "").trim();
	if (!taskId) throw new Error("Missing taskId query parameter.");
	if (!baseRef) throw new Error("Missing baseRef query parameter.");
	return { taskId, baseRef, mode: input.mode ?? "working_copy" };
}

// ── Error response factories ────────────────────────────────────────────────────

export function createGitBranchErrorResponse(error: unknown): RuntimeGitCheckoutResponse & RuntimeGitMergeResponse {
	return { ok: false, branch: "", summary: { ...EMPTY_GIT_SUMMARY }, output: "", error: errorMessage(error) };
}

export function createGitOutputErrorResponse(error: unknown): RuntimeGitDiscardResponse {
	return { ok: false, summary: { ...EMPTY_GIT_SUMMARY }, output: "", error: errorMessage(error) };
}
