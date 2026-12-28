import { TRPCError } from "@trpc/server";
import type { RuntimeConfigState } from "../../config";
import {
	buildRuntimeConfigResponse,
	toGlobalRuntimeConfigState,
	updateGlobalRuntimeConfig,
	updateRuntimeConfig,
} from "../../config";
import { GLOBAL_CONFIG_FIELDS } from "../../config/global-config-fields";
import { preserveUnavailableRuntimeConfig } from "../../config/runtime-config";
import type { IRuntimeBroadcaster, IRuntimeConfigProvider, RuntimeCapabilities } from "../../core";
import { type LogLevel, parseRuntimeConfigSaveRequest, setLogLevel } from "../../core";
import type { RuntimeTrpcProjectScope } from "../app-router-context";
import { applyRuntimeMutationEffects, createLogLevelBroadcastEffects } from "../runtime-mutation-effects";

export interface SaveConfigDeps {
	config: IRuntimeConfigProvider;
	broadcaster: Pick<IRuntimeBroadcaster, "broadcastLogLevel" | "broadcastConfigChanged">;
	getActiveProjectId: () => string | null;
	runtimeCapabilities: RuntimeCapabilities;
	onCodeNavigationConfigChanged: () => Promise<void>;
}

function combineConfig(global: RuntimeConfigState, project: RuntimeConfigState) {
	return {
		...global,
		projectConfigPath: project.projectConfigPath,
		shortcuts: project.shortcuts,
		defaultBaseRef: project.defaultBaseRef,
		defaultUseWorktree: project.defaultUseWorktree,
		worktreeSetupScript: project.worktreeSetupScript,
		pinnedBranches: project.pinnedBranches,
	};
}

export async function handleSaveConfig(
	projectScope: RuntimeTrpcProjectScope | null,
	input: unknown,
	deps: SaveConfigDeps,
) {
	const parsed = parseRuntimeConfigSaveRequest(input);
	let observed: RuntimeConfigState | undefined;
	let codeNavigationChanged = false;
	const onUpdated = (previous: RuntimeConfigState, next: RuntimeConfigState) => {
		const active = deps.config.getActiveRuntimeConfig();
		const activeProjectId = deps.getActiveProjectId();
		const sameProject = projectScope?.projectId === activeProjectId;
		observed = preserveUnavailableRuntimeConfig(projectScope?.projectId ?? null, next, active);
		codeNavigationChanged =
			previous.codeNavigationEnabled !== next.codeNavigationEnabled ||
			!GLOBAL_CONFIG_FIELDS.lspServers.equals(previous.lspServers, next.lspServers);
		setLogLevel(observed.logLevel as LogLevel);
		// Publish globals while the persistence lock still orders this save. An
		// inactive project may save global settings, but cannot replace the active
		// project's shortcuts, branches, or worktree settings.
		deps.config.setActiveRuntimeConfig(
			!activeProjectId
				? toGlobalRuntimeConfigState(observed)
				: sameProject
					? observed
					: combineConfig(observed, active),
		);
	};
	const publishChanges = async () => {
		// Retire old sessions before fallible presentation work; an unchanged retry
		// cannot recover a skipped reset, including after a partial commit.
		if (codeNavigationChanged) await deps.onCodeNavigationConfigChanged();
		deps.broadcaster.broadcastConfigChanged?.(projectScope?.projectId ?? null);
		const effects = createLogLevelBroadcastEffects(deps.config.getActiveRuntimeConfig().logLevel as LogLevel);
		await applyRuntimeMutationEffects(deps.broadcaster, effects);
	};
	let nextRuntimeConfig: RuntimeConfigState;
	try {
		if (projectScope) {
			nextRuntimeConfig = await updateRuntimeConfig(projectScope.projectId, parsed, onUpdated);
		} else {
			const activeRuntimeConfig = deps.config.getActiveRuntimeConfig();
			if (!activeRuntimeConfig) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "No active runtime config is available.",
				});
			}
			nextRuntimeConfig = await updateGlobalRuntimeConfig(activeRuntimeConfig, parsed, onUpdated);
		}
	} catch (error) {
		if (observed) {
			try {
				await publishChanges();
			} catch (effectError) {
				// Preserve the user's partial-save recovery instructions if notification fails too.
				throw new AggregateError(
					[error, effectError],
					error instanceof Error ? error.message : "Settings save failed.",
				);
			}
		}
		throw error;
	}
	await publishChanges();
	return await buildRuntimeConfigResponse(observed ?? nextRuntimeConfig, deps.runtimeCapabilities);
}
