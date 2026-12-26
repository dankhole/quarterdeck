import { resolve } from "node:path";
import { UiPreferencesStore } from "../config/ui-preferences-store.js";
import { parseRuntimeTaskWorkspaceTerminalId } from "../core/api/task-session";
import type { RuntimeTaskUsageRequest, RuntimeTaskUsageResponse } from "../core/api/task-usage";
import type { TaskWorkspacePreviewRequest } from "../core/api/task-workspace-preview";
import type { RuntimeUiPreferencesPatch } from "../core/api/ui-preferences.js";

// Coordinates the runtime-side TRPC handlers used by the browser.
// Each handler is a standalone function in src/trpc/handlers/. This class
// is a thin dispatcher that delegates to them, providing the shared
// dependency bag each handler needs.

import { AgentModelCatalogCache } from "../config/agent-model-catalog-cache";
import { loadCodexModelCatalog } from "../config/codex-model-catalog";
import { loadPiModelCatalog } from "../config/pi-model-catalog.js";
import { PiModelCatalogCache } from "../config/pi-model-catalog-cache.js";
import { PiModelDiscoveryPool } from "../config/pi-model-discovery-pool.js";
import type { ConversationSourceHintReader } from "../conversation/types";
import type {
	IRuntimeBroadcaster,
	IRuntimeConfigProvider,
	IRuntimeHostIntegrations,
	TaskResourceOperationRunner,
} from "../core";
import type { RuntimeDiagnostics } from "../diagnostics";
import type { ProjectTaskLifecycleService } from "../server/project-task-lifecycle-service";
import type { TaskSessionStartServiceResult } from "../server/task-session-start-service";
import type { TerminalSessionManager } from "../terminal";
import type { RuntimeTrpcContext, RuntimeTrpcProjectScope } from "./app-router-context";
import { handleLoadConfig } from "./handlers/load-config";
import { handleOpenFile } from "./handlers/open-file";
import { handleOpenProject } from "./handlers/open-project";
import { handleReadTaskConversation } from "./handlers/read-task-conversation";
import { handleReadTaskUsage } from "./handlers/read-task-usage";
import { handleSaveConfig } from "./handlers/save-config";
import { handleSendTaskSessionInput } from "./handlers/send-task-session-input";
import { handleSetLogLevel } from "./handlers/set-log-level";
import { handleStartShellSession, type StartShellSessionDeps } from "./handlers/start-shell-session";
import { handleStartTaskSession } from "./handlers/start-task-session";
import { handleStopTaskSession } from "./handlers/stop-task-session";
import {
	handleGetTaskWorkspacePreview,
	handleOpenTaskWorkspacePreview,
	type PreviewSessionLookup,
} from "./handlers/task-workspace-preview";

export interface CreateRuntimeApiDependencies {
	diagnostics?: Pick<RuntimeDiagnostics, "recordPiCatalogRefreshFailure">;
	runProjectOperation: RuntimeTrpcContext["runProjectOperation"];
	config: IRuntimeConfigProvider;
	broadcaster: Pick<
		IRuntimeBroadcaster,
		"broadcastRuntimeProjectStateUpdated" | "broadcastLogLevel" | "broadcastUiPreferences" | "broadcastConfigChanged"
	>;
	getActiveProjectId: () => string | null;
	getScopedTerminalManager: (scope: RuntimeTrpcProjectScope) => Promise<TerminalSessionManager>;
	taskResourceOperations: TaskResourceOperationRunner;
	resolveInteractiveShellCommand: () => { binary: string; args: string[] };
	assignPreparedTaskWorktree?: StartShellSessionDeps["assignPreparedTaskWorktree"];
	hostIntegrations: IRuntimeHostIntegrations;
	onCodeNavigationConfigChanged: () => Promise<void>;
	conversationSourceHints?: ConversationSourceHintReader;
	taskUsage?: Parameters<typeof handleReadTaskUsage>[2];
	taskLifecycle?: Pick<ProjectTaskLifecycleService, "execute" | "getOperation" | "clearTrash">;
	assertNativeStartAllowed?: (scope: RuntimeTrpcProjectScope, taskId: string) => Promise<void>;
	onTaskSessionStarted?: (scope: RuntimeTrpcProjectScope, result: TaskSessionStartServiceResult) => Promise<void>;
	assertNativeInputAllowed?: (scope: RuntimeTrpcProjectScope, taskId: string) => Promise<void>;
	stopTaskSession?: (
		scope: RuntimeTrpcProjectScope,
		taskId: string,
		sessionInstanceId?: string,
		waitForExit?: boolean,
	) => Promise<{
		summary: Awaited<ReturnType<TerminalSessionManager["stopTaskSessionAndWaitForExit"]>>["summary"];
		requestedSessionInstanceId: string | null;
		didExit: boolean;
		outcome: "not_running" | "exited" | "timed_out" | "failed";
		error?: string;
	}>;
}

type RuntimeApi = RuntimeTrpcContext["runtimeApi"];

class RuntimeApiImpl implements RuntimeApi {
	private readonly uiPreferences = new UiPreferencesStore();
	private readonly codexModelCatalog = new AgentModelCatalogCache("codex", loadCodexModelCatalog);
	private readonly piModelCatalog = new PiModelCatalogCache();
	private readonly piModelDiscovery = new PiModelDiscoveryPool();

	constructor(private readonly deps: CreateRuntimeApiDependencies) {}

	async getUiPreferences() {
		return await this.uiPreferences.read();
	}

	async patchUiPreferences(input: RuntimeUiPreferencesPatch) {
		const preferences = await this.uiPreferences.patch(input);
		this.deps.broadcaster.broadcastUiPreferences?.(preferences);
		return preferences;
	}

	// ── Config ────────────────────────────────────────────────────────────

	peekCodexModels(projectScope: RuntimeTrpcProjectScope) {
		return this.codexModelCatalog.peek(projectScope.projectPath);
	}

	async codexModels(projectScope: RuntimeTrpcProjectScope | null) {
		return this.codexModelCatalog.get(async () => {
			const config = projectScope
				? await this.deps.config.loadScopedRuntimeConfig(projectScope)
				: this.deps.config.getActiveRuntimeConfig();
			if (!config) throw new Error("No active runtime config provider is available.");
			return config;
		}, projectScope?.projectPath ?? process.cwd());
	}

	async piModels(projectScope: RuntimeTrpcProjectScope, cachedOnly = false) {
		const cwd = resolve(projectScope.projectPath);
		const key = JSON.stringify([projectScope.projectId, cwd]);
		if (cachedOnly) return this.piModelCatalog.read(key);
		return this.piModelCatalog.refresh(
			key,
			() => loadPiModelCatalog(cwd, this.piModelDiscovery),
			(category, durationMs, usedCachedModels, stage) => {
				this.deps.diagnostics?.recordPiCatalogRefreshFailure({
					category,
					...(stage === undefined ? {} : { stage }),
					durationMs,
					cachedModelsAvailable: usedCachedModels,
					cachedModelsUsed: usedCachedModels,
				});
			},
		);
	}

	closePiModelDiscovery(): Promise<void> {
		return this.piModelDiscovery.close();
	}

	async loadConfig(projectScope: RuntimeTrpcProjectScope | null) {
		return handleLoadConfig(projectScope, {
			config: this.deps.config,
			runtimeCapabilities: this.deps.hostIntegrations.capabilities,
		});
	}

	async saveConfig(projectScope: RuntimeTrpcProjectScope | null, input: unknown) {
		return await handleSaveConfig(projectScope, input, {
			config: this.deps.config,
			broadcaster: this.deps.broadcaster,
			getActiveProjectId: this.deps.getActiveProjectId,
			runtimeCapabilities: this.deps.hostIntegrations.capabilities,
			onCodeNavigationConfigChanged: this.deps.onCodeNavigationConfigChanged,
		});
	}

	// ── Sessions ──────────────────────────────────────────────────────────

	async readTaskConversation(projectScope: RuntimeTrpcProjectScope, input: unknown) {
		return handleReadTaskConversation(projectScope, input, this.deps);
	}

	async readTaskUsage(
		projectScope: RuntimeTrpcProjectScope,
		input: RuntimeTaskUsageRequest,
	): Promise<RuntimeTaskUsageResponse> {
		return this.deps.taskUsage ? handleReadTaskUsage(projectScope, input, this.deps.taskUsage) : { agent: null };
	}

	async startTaskSession(projectScope: RuntimeTrpcProjectScope, input: unknown) {
		return handleStartTaskSession(projectScope, input, this.deps);
	}

	async stopTaskSession(projectScope: RuntimeTrpcProjectScope, input: unknown) {
		return handleStopTaskSession(projectScope, input, this.deps);
	}

	async executeTaskLifecycle(
		projectScope: RuntimeTrpcProjectScope,
		input: Parameters<ProjectTaskLifecycleService["execute"]>[1],
	) {
		if (!this.deps.taskLifecycle) {
			throw new Error("Task lifecycle service is not configured.");
		}
		return await this.deps.taskLifecycle.execute(projectScope, input);
	}

	async clearTrash(
		projectScope: RuntimeTrpcProjectScope,
		input: Parameters<ProjectTaskLifecycleService["clearTrash"]>[1],
	) {
		if (!this.deps.taskLifecycle) throw new Error("Task lifecycle service is not configured.");
		return await this.deps.taskLifecycle.clearTrash(projectScope, input);
	}

	async getTaskLifecycleOperation(projectScope: RuntimeTrpcProjectScope, operationId: string) {
		if (!this.deps.taskLifecycle) {
			throw new Error("Task lifecycle service is not configured.");
		}
		return await this.deps.taskLifecycle.getOperation(projectScope, operationId);
	}

	async sendTaskSessionInput(projectScope: RuntimeTrpcProjectScope, input: unknown) {
		return handleSendTaskSessionInput(projectScope, input, this.deps);
	}

	// ── Shell ─────────────────────────────────────────────────────────────

	async startShellSession(projectScope: RuntimeTrpcProjectScope, input: unknown) {
		return handleStartShellSession(projectScope, input, this.deps);
	}

	private async createPreviewLookup(
		scope: RuntimeTrpcProjectScope,
		{ taskId, sessionInstanceId }: TaskWorkspacePreviewRequest,
	): Promise<PreviewSessionLookup> {
		if (parseRuntimeTaskWorkspaceTerminalId(taskId)?.kind !== "command") return () => ({ state: "not_running" });
		const manager = await this.deps.getScopedTerminalManager(scope);
		return () => {
			const summary = manager.store.getSummary(taskId);
			if (summary?.sessionInstanceId !== sessionInstanceId || summary.state !== "running" || !summary.pid) {
				return { state: "not_running" };
			}
			const process = manager.getTaskSessionProcessIdentity(taskId);
			if (process?.sessionInstanceId !== sessionInstanceId) return { state: "not_running" };
			const preview = manager.getTaskWorkspacePreviewLaunch(taskId, sessionInstanceId);
			if (preview === undefined) return { state: "not_running" };
			return preview === null ? { state: "unconfigured" } : { state: "running", preview };
		};
	}

	async getTaskWorkspacePreview(scope: RuntimeTrpcProjectScope, input: TaskWorkspacePreviewRequest) {
		return await handleGetTaskWorkspacePreview(await this.createPreviewLookup(scope, input));
	}

	async openTaskWorkspacePreview(scope: RuntimeTrpcProjectScope, input: TaskWorkspacePreviewRequest) {
		const terminal = parseRuntimeTaskWorkspaceTerminalId(input.taskId);
		if (terminal?.kind !== "command") return { ok: false as const, error: "Select a saved command terminal first." };
		return await this.deps.taskResourceOperations.run(
			scope.projectId,
			terminal.taskId,
			async () =>
				await handleOpenTaskWorkspacePreview(
					await this.createPreviewLookup(scope, input),
					this.deps.hostIntegrations,
					{
						projectId: scope.projectId,
						taskId: terminal.taskId,
					},
				),
		);
	}

	async openProject(projectScope: RuntimeTrpcProjectScope, input: unknown) {
		return handleOpenProject(projectScope, input, { hostIntegrations: this.deps.hostIntegrations });
	}

	// ── Debug / utility ───────────────────────────────────────────────────

	async setLogLevel(level: "debug" | "info" | "warn" | "error") {
		return await handleSetLogLevel(level, this.deps);
	}

	async openFile(projectScope: RuntimeTrpcProjectScope | null, input: { filePath: string }) {
		return handleOpenFile(projectScope, input, this.deps);
	}
}

export function createRuntimeApi(deps: CreateRuntimeApiDependencies): RuntimeApiImpl {
	return new RuntimeApiImpl(deps);
}
