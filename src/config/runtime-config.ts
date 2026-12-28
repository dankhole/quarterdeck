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
	toRuntimeConfigState,
} from "./runtime-config-normalizers";
import {
	getBlockedConfigScopes,
	getRuntimeConfigLockRequests,
	getRuntimeGlobalConfigPath,
	type RuntimeConfigFiles,
	readRuntimeConfigFiles,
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
export { getRuntimeGlobalConfigPath, getRuntimeProjectConfigPath } from "./runtime-config-persistence";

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

function stateFromFiles(files: RuntimeConfigFiles): RuntimeConfigState {
	return toRuntimeConfigState({
		globalConfigPath: files.globalConfigPath,
		projectConfigPath: files.projectConfigPath,
		globalConfig: files.global.value,
		projectConfig: files.project?.value ?? null,
		pinnedBranches: files.pins?.value ?? [],
	});
}

function projectFields(state: RuntimeConfigState) {
	const { shortcuts, defaultBaseRef, defaultUseWorktree, worktreeSetupScript } = state;
	return { shortcuts, defaultBaseRef, defaultUseWorktree, worktreeSetupScript };
}

function globalFieldsChanged(current: RuntimeConfigState, next: RuntimeConfigState): boolean {
	return (
		hasGlobalConfigFieldChanges(current, next) ||
		next.selectedAgentId !== current.selectedAgentId ||
		next.selectedShortcutLabel !== current.selectedShortcutLabel ||
		next.commitPromptTemplate !== current.commitPromptTemplate ||
		next.openPrPromptTemplate !== current.openPrPromptTemplate ||
		next.worktreeSystemPromptTemplate !== current.worktreeSystemPromptTemplate ||
		JSON.stringify(next.promptShortcuts) !== JSON.stringify(current.promptShortcuts) ||
		JSON.stringify(next.hiddenDefaultPromptShortcuts) !== JSON.stringify(current.hiddenDefaultPromptShortcuts) ||
		JSON.stringify(next.audibleNotificationEvents) !== JSON.stringify(current.audibleNotificationEvents) ||
		JSON.stringify(next.audibleNotificationSuppressCurrentProject) !==
			JSON.stringify(current.audibleNotificationSuppressCurrentProject)
	);
}

function assertRequestedDestinationsWritable(files: RuntimeConfigFiles, updates: RuntimeConfigUpdateInput) {
	// A requested value equal to a fallback (notably disabling an opt-in) is not
	// proof that the unreadable file already contains that value.
	const { shortcuts, defaultBaseRef, defaultUseWorktree, worktreeSetupScript, pinnedBranches, ...global } = updates;
	if (files.global.error && Object.values(global).some((value) => value !== undefined)) throw files.global.error;
	if (
		files.project?.error &&
		[shortcuts, defaultBaseRef, defaultUseWorktree, worktreeSetupScript].some((value) => value !== undefined)
	) {
		throw files.project.error;
	}
	if (files.pins?.error && pinnedBranches !== undefined) throw files.pins.error;
}

async function applyConfigUpdates(
	files: RuntimeConfigFiles,
	current: RuntimeConfigState,
	updates: RuntimeConfigUpdateInput,
	onUpdated?: RuntimeConfigUpdateObserver,
): Promise<RuntimeConfigState> {
	const { projectConfigPath, projectId } = files;
	assertRequestedDestinationsWritable(files, updates);
	const mergedFields = mergeGlobalConfigFields(extractGlobalConfigFields(current), updates);
	const nextSelectedAgentId = updates.selectedAgentId ?? current.selectedAgentId;
	if (updates.selectedAgentId !== undefined) {
		// Both callers have already probed this exact agent before locking.
		await assertSelectedAgentRunnable(nextSelectedAgentId, { forceRefresh: false });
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
	const next = createRuntimeConfigStateFromValues({
		...mergedFields,
		globalConfigPath: current.globalConfigPath,
		projectConfigPath: current.projectConfigPath,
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

	const globalChanged = globalFieldsChanged(current, next);
	const projectChanged =
		projectConfigPath !== null &&
		(!areRuntimeProjectShortcutsEqual(next.shortcuts, current.shortcuts) ||
			next.defaultBaseRef !== current.defaultBaseRef ||
			next.defaultUseWorktree !== current.defaultUseWorktree ||
			next.worktreeSetupScript !== current.worktreeSetupScript ||
			// An explicit shortcut save also commits IDs projected from legacy rows.
			(updates.shortcuts !== undefined &&
				next.shortcuts.some((shortcut, index) => shortcut.id !== files.project?.value?.shortcuts?.[index]?.id)));
	const pinsChanged =
		projectId !== null && JSON.stringify(next.pinnedBranches) !== JSON.stringify(current.pinnedBranches);

	const saved: string[] = [];
	let destination = "global settings";
	let committed = current;
	try {
		if (globalChanged) {
			// Keep missing built-in prompts implicit when the caller submits custom rows.
			await writeRuntimeGlobalConfigFile(files, { ...next, promptShortcuts: nextPromptShortcuts });
			committed = { ...next, ...projectFields(current), pinnedBranches: current.pinnedBranches };
			saved.push(destination);
		}
		if (projectChanged) {
			destination = "project settings";
			await writeRuntimeProjectConfigFile(files, next);
			committed = { ...committed, ...projectFields(next) };
			saved.push(destination);
		}
		if (pinsChanged) {
			destination = "pinned branches";
			await writePinnedBranchesFile(files, next.pinnedBranches);
		}
	} catch (cause) {
		if (!saved.length) throw cause;
		// Publish just the committed prefix while the locks still order this save.
		onUpdated?.(current, committed);
		throw new Error(
			`Settings partially saved: ${saved.join(", ")}. Could not save ${destination}. Retry to save the remaining changes.`,
			{ cause },
		);
	}
	onUpdated?.(current, next);
	return next;
}

// --- Public API ---

type RuntimeConfigUpdateObserver = (previous: RuntimeConfigState, next: RuntimeConfigState) => void;

/** Fallback defaults are safe for startup, not evidence of a change to an already loaded scope. */
export function preserveUnavailableRuntimeConfig(
	projectId: string | null,
	next: RuntimeConfigState,
	active: RuntimeConfigState,
): RuntimeConfigState {
	const blocked = getBlockedConfigScopes(projectId);
	if (!blocked.global && !blocked.project && !blocked.pins) return next;
	const sameProject = next.projectConfigPath !== null && next.projectConfigPath === active.projectConfigPath;
	return {
		...(blocked.global ? active : next),
		projectConfigPath: next.projectConfigPath,
		...projectFields(blocked.project && sameProject ? active : next),
		pinnedBranches: blocked.pins && sameProject ? active.pinnedBranches : next.pinnedBranches,
	};
}

export async function loadRuntimeConfig(projectId?: string | null): Promise<RuntimeConfigState> {
	const files = await readRuntimeConfigFiles(projectId ?? null);
	if (files.global.status !== "missing") return stateFromFiles(files);
	// Never hold the config locks across detection. Recheck absence after the probe.
	const selectedAgentId = await pickBestInstalledAgentId();
	return await lockedFileSystem.withLocks(getRuntimeConfigLockRequests(projectId), async () => {
		const latest = await readRuntimeConfigFiles(projectId ?? null);
		if (latest.global.status === "missing" && selectedAgentId) {
			await writeRuntimeGlobalConfigFile(latest, { selectedAgentId });
			latest.global = { status: "loaded", value: { selectedAgentId } };
		}
		return stateFromFiles(latest);
	});
}

export async function loadGlobalRuntimeConfig(): Promise<RuntimeConfigState> {
	return await loadRuntimeConfig(null);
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
		// Full replacements also canonicalize legacy files, so check every destination.
		const files = await readRuntimeConfigFiles(projectId);
		const { globalConfigPath, projectConfigPath } = files;
		const error = files.global.error ?? files.project?.error ?? files.pins?.error;
		if (error) throw error;
		await writeRuntimeGlobalConfigFile(files, globalFields);
		await writeRuntimeProjectConfigFile(files, {
			shortcuts,
			defaultBaseRef,
			defaultUseWorktree,
			worktreeSetupScript,
		});
		await writePinnedBranchesFile(files, pinnedBranches);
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
		const files = await readRuntimeConfigFiles(projectId);
		const { projectConfigPath } = files;
		const current = stateFromFiles(files);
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
		return await applyConfigUpdates(files, current, { ...updates, shortcuts }, onUpdated);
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
		const files = await readRuntimeConfigFiles(null);
		const previous = {
			...stateFromFiles(files),
			...projectFields(current),
			projectConfigPath: current.projectConfigPath,
			pinnedBranches: current.pinnedBranches,
		};
		return await applyConfigUpdates(files, previous, updates, onUpdated);
	});
}
