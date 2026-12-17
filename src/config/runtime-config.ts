// Public API for runtime config: load, save, update.
// Orchestrates normalizers (pure) and persistence (I/O).
import type { PromptShortcut, RuntimeAgentId, RuntimeProjectShortcut } from "../core";
import { lockedFileSystem } from "../fs";
import { detectRunnableAgentIds, getAgentAvailability } from "./agent-registry";
import type { AudibleNotificationEvents, AudibleNotificationSuppressCurrentProject } from "./config-defaults";
import {
	extractGlobalConfigFields,
	type GlobalConfigFieldValues,
	hasGlobalConfigFieldChanges,
	mergeGlobalConfigFields,
} from "./global-config-fields";
import {
	createRuntimeConfigStateFromValues,
	normalizeAudibleNotificationEvents,
	normalizeAudibleNotificationSuppressCurrentProject,
	normalizeShortcuts,
	normalizeWorktreeSetupScript,
	pickBestInstalledAgentIdFromDetected,
	type RuntimeConfigState,
	type RuntimeConfigUpdateInput,
	type RuntimeProjectConfigFileShape,
	toRuntimeConfigState,
} from "./runtime-config-normalizers";
import {
	getRuntimeConfigLockRequests,
	getRuntimeGlobalConfigPath,
	readPinnedBranchesFile,
	readRuntimeConfigFile,
	readRuntimeConfigFiles,
	resolveRuntimeConfigPaths,
	writePinnedBranchesFile,
	writeRuntimeGlobalConfigFile,
	writeRuntimeProjectConfigFile,
} from "./runtime-config-persistence";
import { areRuntimeProjectShortcutsEqual, getChangedProjectShortcutLabelError } from "./shortcut-utils";

// --- Re-exports (preserves existing public API surface) ---

export type { AudibleNotificationEvents, AudibleNotificationSuppressCurrentProject } from "./config-defaults";
export { DEFAULT_PROMPT_SHORTCUTS } from "./config-defaults";
export type { RuntimeConfigState, RuntimeConfigUpdateInput } from "./runtime-config-normalizers";
export {
	DEFAULT_RUNTIME_CONFIG_STATE,
	normalizeHiddenDefaultPromptShortcuts,
	normalizePromptShortcuts,
	pickBestInstalledAgentIdFromDetected,
	toGlobalRuntimeConfigState,
} from "./runtime-config-normalizers";
export {
	getLegacyProjectConfigPath,
	getRuntimeGlobalConfigPath,
	getRuntimeProjectConfigPath,
	migrateLegacyProjectConfig,
} from "./runtime-config-persistence";

// --- Internal helpers ---

async function pickBestInstalledAgentId() {
	return pickBestInstalledAgentIdFromDetected(await detectRunnableAgentIds());
}

async function assertSelectedAgentRunnable(
	selectedAgentId: RuntimeAgentId,
	options: { forceRefresh?: boolean } = {},
): Promise<void> {
	const availability = await getAgentAvailability(selectedAgentId, {
		allowStale: false,
		forceRefresh: options.forceRefresh ?? true,
	});
	if (!availability.installed) {
		if (availability.transient) {
			// `availability.statusMessage` is written for the task-launch context
			// ("Retry the task.") which reads oddly here: Settings is only switching
			// the selected agent, not retrying a task.
			throw new Error(
				`Quarterdeck could not confirm "${selectedAgentId}" is runnable right now (the availability check ${
					availability.reason === "probe_timeout" ? "timed out" : "failed"
				}). Try again in a moment.`,
			);
		}
		throw new Error(availability.statusMessage ?? `Selected agent "${selectedAgentId}" is not runnable.`);
	}
}

async function loadRuntimeConfigLocked(projectId?: string | null): Promise<RuntimeConfigState> {
	const configFiles = await readRuntimeConfigFiles(projectId ?? null);
	if (configFiles.globalConfig === null) {
		const autoSelectedAgentId = await pickBestInstalledAgentId();
		if (autoSelectedAgentId) {
			await writeRuntimeGlobalConfigFile(configFiles.globalConfigPath, {
				selectedAgentId: autoSelectedAgentId,
			});
			configFiles.globalConfig = {
				selectedAgentId: autoSelectedAgentId,
			};
		}
	}
	const pinnedBranches = projectId ? await readPinnedBranchesFile(projectId) : [];
	return toRuntimeConfigState({ ...configFiles, pinnedBranches });
}

async function applyConfigUpdates({
	globalConfigPath,
	projectConfigPath,
	projectId,
	current,
	updates,
	agentAvailabilityPreValidated = false,
}: {
	globalConfigPath: string;
	projectConfigPath: string | null;
	projectId: string | null;
	current: RuntimeConfigState;
	updates: RuntimeConfigUpdateInput;
	/**
	 * The caller already ran a full `assertSelectedAgentRunnable` probe for this
	 * exact `updates.selectedAgentId` before acquiring the config lock (see
	 * `updateRuntimeConfig`), so a slow probe never holds the lock and starves
	 * concurrent config writers. Re-validate here using only the now-warm cache
	 * (no forced reprobe); a cache miss still falls back to a real probe.
	 */
	agentAvailabilityPreValidated?: boolean;
}): Promise<RuntimeConfigState> {
	const currentFields = extractGlobalConfigFields(current);
	const mergedFields = mergeGlobalConfigFields(currentFields, updates);

	const nextSelectedAgentId = updates.selectedAgentId ?? current.selectedAgentId;
	if (updates.selectedAgentId !== undefined) {
		await assertSelectedAgentRunnable(nextSelectedAgentId, { forceRefresh: !agentAvailabilityPreValidated });
	}
	const nextSelectedShortcutLabel =
		updates.selectedShortcutLabel === undefined ? current.selectedShortcutLabel : updates.selectedShortcutLabel;
	const nextCommitPromptTemplate = updates.commitPromptTemplate ?? current.commitPromptTemplate;
	const nextOpenPrPromptTemplate = updates.openPrPromptTemplate ?? current.openPrPromptTemplate;
	const nextWorktreeSystemPromptTemplate =
		updates.worktreeSystemPromptTemplate ?? current.worktreeSystemPromptTemplate;
	const nextAudibleNotificationEvents = updates.audibleNotificationEvents
		? normalizeAudibleNotificationEvents({
				...current.audibleNotificationEvents,
				...updates.audibleNotificationEvents,
			})
		: current.audibleNotificationEvents;
	const nextAudibleNotificationSuppressCurrentProject = updates.audibleNotificationSuppressCurrentProject
		? normalizeAudibleNotificationSuppressCurrentProject({
				...current.audibleNotificationSuppressCurrentProject,
				...updates.audibleNotificationSuppressCurrentProject,
			})
		: current.audibleNotificationSuppressCurrentProject;
	const nextShortcuts = projectConfigPath !== null ? (updates.shortcuts ?? current.shortcuts) : current.shortcuts;
	const nextPinnedBranches = projectId ? (updates.pinnedBranches ?? current.pinnedBranches) : current.pinnedBranches;
	const nextDefaultBaseRef = projectConfigPath
		? (updates.defaultBaseRef ?? current.defaultBaseRef)
		: current.defaultBaseRef;
	const nextDefaultUseWorktree = projectConfigPath
		? (updates.defaultUseWorktree ?? current.defaultUseWorktree)
		: current.defaultUseWorktree;
	const nextWorktreeSetupScript = projectConfigPath
		? normalizeWorktreeSetupScript(updates.worktreeSetupScript ?? current.worktreeSetupScript)
		: current.worktreeSetupScript;
	const nextPromptShortcuts = updates.promptShortcuts ?? current.promptShortcuts;
	const nextHiddenDefaults = updates.hiddenDefaultPromptShortcuts ?? current.hiddenDefaultPromptShortcuts;
	const pinnedBranchesChanged =
		projectId !== null && JSON.stringify(nextPinnedBranches) !== JSON.stringify(current.pinnedBranches);

	const hasChanges =
		hasGlobalConfigFieldChanges(currentFields, mergedFields) ||
		nextSelectedAgentId !== current.selectedAgentId ||
		nextSelectedShortcutLabel !== current.selectedShortcutLabel ||
		nextCommitPromptTemplate !== current.commitPromptTemplate ||
		nextOpenPrPromptTemplate !== current.openPrPromptTemplate ||
		nextWorktreeSystemPromptTemplate !== current.worktreeSystemPromptTemplate ||
		JSON.stringify(nextPromptShortcuts) !== JSON.stringify(current.promptShortcuts) ||
		JSON.stringify(nextHiddenDefaults) !== JSON.stringify(current.hiddenDefaultPromptShortcuts) ||
		nextAudibleNotificationEvents.permission !== current.audibleNotificationEvents.permission ||
		nextAudibleNotificationEvents.review !== current.audibleNotificationEvents.review ||
		nextAudibleNotificationEvents.failure !== current.audibleNotificationEvents.failure ||
		nextAudibleNotificationSuppressCurrentProject.permission !==
			current.audibleNotificationSuppressCurrentProject.permission ||
		nextAudibleNotificationSuppressCurrentProject.review !==
			current.audibleNotificationSuppressCurrentProject.review ||
		nextAudibleNotificationSuppressCurrentProject.failure !==
			current.audibleNotificationSuppressCurrentProject.failure ||
		(projectConfigPath !== null && !areRuntimeProjectShortcutsEqual(nextShortcuts, current.shortcuts)) ||
		nextDefaultBaseRef !== current.defaultBaseRef ||
		nextDefaultUseWorktree !== current.defaultUseWorktree ||
		nextWorktreeSetupScript !== current.worktreeSetupScript ||
		pinnedBranchesChanged;

	const projectConfig = {
		shortcuts: nextShortcuts,
		defaultBaseRef: nextDefaultBaseRef,
		defaultUseWorktree: nextDefaultUseWorktree,
		worktreeSetupScript: nextWorktreeSetupScript,
	};
	if (!hasChanges) {
		// An explicit shortcut save also commits the deterministic IDs projected from legacy rows.
		if (projectConfigPath !== null && updates.shortcuts !== undefined && nextShortcuts.length > 0) {
			const persisted = await readRuntimeConfigFile<RuntimeProjectConfigFileShape>(projectConfigPath);
			if (nextShortcuts.some((shortcut, index) => shortcut.id !== persisted?.shortcuts?.[index]?.id)) {
				await writeRuntimeProjectConfigFile(projectConfigPath, projectConfig);
			}
		}
		return current;
	}

	await writeRuntimeGlobalConfigFile(globalConfigPath, {
		...mergedFields,
		selectedAgentId: nextSelectedAgentId,
		selectedShortcutLabel: nextSelectedShortcutLabel,
		promptShortcuts: nextPromptShortcuts,
		hiddenDefaultPromptShortcuts: nextHiddenDefaults,
		commitPromptTemplate: nextCommitPromptTemplate,
		openPrPromptTemplate: nextOpenPrPromptTemplate,
		worktreeSystemPromptTemplate: nextWorktreeSystemPromptTemplate,
		audibleNotificationEvents: nextAudibleNotificationEvents,
		audibleNotificationSuppressCurrentProject: nextAudibleNotificationSuppressCurrentProject,
	});
	if (projectConfigPath !== null) {
		await writeRuntimeProjectConfigFile(projectConfigPath, projectConfig);
	}
	if (pinnedBranchesChanged && projectId !== null) {
		await writePinnedBranchesFile(projectId, nextPinnedBranches);
	}
	return createRuntimeConfigStateFromValues({
		...mergedFields,
		globalConfigPath,
		projectConfigPath,
		selectedAgentId: nextSelectedAgentId,
		selectedShortcutLabel: nextSelectedShortcutLabel,
		commitPromptTemplate: nextCommitPromptTemplate,
		openPrPromptTemplate: nextOpenPrPromptTemplate,
		worktreeSystemPromptTemplate: nextWorktreeSystemPromptTemplate,
		audibleNotificationEvents: nextAudibleNotificationEvents,
		audibleNotificationSuppressCurrentProject: nextAudibleNotificationSuppressCurrentProject,
		shortcuts: nextShortcuts,
		pinnedBranches: nextPinnedBranches,
		defaultBaseRef: nextDefaultBaseRef,
		defaultUseWorktree: nextDefaultUseWorktree,
		worktreeSetupScript: nextWorktreeSetupScript,
		promptShortcuts: nextPromptShortcuts,
		hiddenDefaultPromptShortcuts: nextHiddenDefaults,
	});
}

// --- Public API ---

type RuntimeConfigUpdateObserver = (previous: RuntimeConfigState, next: RuntimeConfigState) => void;

export async function loadRuntimeConfig(projectId?: string | null): Promise<RuntimeConfigState> {
	const configFiles = await readRuntimeConfigFiles(projectId ?? null);
	if (configFiles.globalConfig !== null) {
		const pinnedBranches = projectId ? await readPinnedBranchesFile(projectId) : [];
		return toRuntimeConfigState({ ...configFiles, pinnedBranches });
	}
	return await lockedFileSystem.withLocks(
		getRuntimeConfigLockRequests(projectId),
		async () => await loadRuntimeConfigLocked(projectId),
	);
}

export async function loadGlobalRuntimeConfig(): Promise<RuntimeConfigState> {
	const configFiles = await readRuntimeConfigFiles(null);
	if (configFiles.globalConfig !== null) {
		return toRuntimeConfigState(configFiles);
	}
	return await lockedFileSystem.withLocks(
		getRuntimeConfigLockRequests(null),
		async () => await loadRuntimeConfigLocked(null),
	);
}

export async function saveRuntimeConfig(
	projectId: string | null,
	config: GlobalConfigFieldValues & {
		selectedAgentId: RuntimeAgentId;
		selectedShortcutLabel: string | null;
		commitPromptTemplate?: string;
		openPrPromptTemplate?: string;
		worktreeSystemPromptTemplate?: string;
		audibleNotificationEvents: AudibleNotificationEvents;
		audibleNotificationSuppressCurrentProject: AudibleNotificationSuppressCurrentProject;
		shortcuts: RuntimeProjectShortcut[];
		pinnedBranches: string[];
		defaultBaseRef: string;
		defaultUseWorktree?: boolean;
		worktreeSetupScript?: string;
		promptShortcuts: PromptShortcut[];
		hiddenDefaultPromptShortcuts: string[];
	},
): Promise<RuntimeConfigState> {
	// Runnability is guarded on the update path (`applyConfigUpdates`) and pre-checked
	// in the Settings dialog. `saveRuntimeConfig` is the low-level writer — do not
	// re-probe here: it would duplicate work and block persistence in edge cases
	// (e.g. shutdown writes, tests that seed configs directly) where the agent
	// availability state is intentionally stale.
	const { globalConfigPath, projectConfigPath } = resolveRuntimeConfigPaths(projectId);
	const {
		shortcuts: rawShortcuts,
		pinnedBranches,
		defaultBaseRef,
		defaultUseWorktree,
		worktreeSetupScript,
		...globalFields
	} = config;
	const shortcuts = normalizeShortcuts(rawShortcuts, { rejectInvalidPreview: true });
	return await lockedFileSystem.withLocks(getRuntimeConfigLockRequests(projectId), async () => {
		await writeRuntimeGlobalConfigFile(globalConfigPath, globalFields);
		await writeRuntimeProjectConfigFile(projectConfigPath, {
			shortcuts,
			defaultBaseRef,
			defaultUseWorktree,
			worktreeSetupScript,
		});
		if (projectId) {
			await writePinnedBranchesFile(projectId, pinnedBranches);
		}
		return createRuntimeConfigStateFromValues({
			...config,
			shortcuts,
			globalConfigPath,
			projectConfigPath,
		});
	});
}

export async function updateRuntimeConfig(
	projectId: string | null,
	updates: RuntimeConfigUpdateInput,
	onUpdated?: RuntimeConfigUpdateObserver,
): Promise<RuntimeConfigState> {
	const { globalConfigPath, projectConfigPath } = resolveRuntimeConfigPaths(projectId);
	const shortcuts =
		updates.shortcuts === undefined
			? undefined
			: normalizeShortcuts(updates.shortcuts, { rejectInvalidPreview: true });
	// Probe agent availability before acquiring the config lock. A slow probe
	// (timeout under load) must never hold the lock, or concurrent config writers
	// exhaust their bounded lock-retry budget. `applyConfigUpdates` re-validates
	// this exact agent from the now-warm cache inside the lock.
	if (updates.selectedAgentId !== undefined) {
		await assertSelectedAgentRunnable(updates.selectedAgentId);
	}
	return await lockedFileSystem.withLocks(getRuntimeConfigLockRequests(projectId), async () => {
		const current = await loadRuntimeConfigLocked(projectId);
		if (projectConfigPath === null && shortcuts?.length) {
			throw new Error("Cannot save project shortcuts without a selected project.");
		}
		if (shortcuts && updates.shortcuts) {
			// Reject empty rows before they can be silently removed by normalization.
			for (const [index, shortcut] of updates.shortcuts.entries()) {
				if (!shortcut.label.trim()) throw new Error(`Command shortcut ${index + 1}: enter a button label.`);
				if (!shortcut.command.trim()) throw new Error(`Command shortcut ${index + 1}: enter a shell command.`);
			}
			const labelError = getChangedProjectShortcutLabelError(shortcuts, current.shortcuts);
			if (labelError) throw new Error(labelError);
		}
		if (projectConfigPath === null && updates.defaultUseWorktree === false) {
			throw new Error("Cannot save a worktree default without a selected project.");
		}
		if (projectConfigPath === null && normalizeWorktreeSetupScript(updates.worktreeSetupScript)) {
			throw new Error("Cannot save a worktree setup script without a selected project.");
		}
		const next = await applyConfigUpdates({
			globalConfigPath,
			projectConfigPath,
			projectId,
			current,
			updates: { ...updates, shortcuts },
			agentAvailabilityPreValidated: updates.selectedAgentId !== undefined,
		});
		// Capture changes under the persistence lock, before another save can replace them.
		onUpdated?.(current, next);
		return next;
	});
}

export async function updateGlobalRuntimeConfig(
	current: RuntimeConfigState,
	updates: RuntimeConfigUpdateInput,
	onUpdated?: RuntimeConfigUpdateObserver,
): Promise<RuntimeConfigState> {
	const globalConfigPath = getRuntimeGlobalConfigPath();
	// Probe agent availability before acquiring the config lock, for the same
	// reason as `updateRuntimeConfig`: a slow probe must never hold the lock and
	// starve concurrent config writers.
	if (updates.selectedAgentId !== undefined) {
		await assertSelectedAgentRunnable(updates.selectedAgentId);
	}
	return await lockedFileSystem.withLocks([{ path: globalConfigPath, type: "file" }], async () => {
		// The caller's active state can predate a concurrent global save. Refresh global
		// values inside the lock while retaining its project-only presentation state.
		const persisted = await loadRuntimeConfigLocked(null);
		const previous = {
			...persisted,
			projectConfigPath: current.projectConfigPath,
			shortcuts: current.shortcuts,
			pinnedBranches: current.pinnedBranches,
			defaultBaseRef: current.defaultBaseRef,
			defaultUseWorktree: current.defaultUseWorktree,
			worktreeSetupScript: current.worktreeSetupScript,
		};
		const result = await applyConfigUpdates({
			globalConfigPath,
			projectConfigPath: null,
			projectId: null,
			current: previous,
			updates,
			agentAvailabilityPreValidated: updates.selectedAgentId !== undefined,
		});
		const next = { ...result, projectConfigPath: current.projectConfigPath };
		onUpdated?.(previous, next);
		return next;
	});
}
