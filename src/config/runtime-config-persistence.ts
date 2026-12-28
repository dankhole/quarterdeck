// File I/O, path resolution, and locking for runtime config.
// Depends on normalizers for pure transformations.
import { lstat, readFile, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { createTaggedLogger, type PromptShortcut, type RuntimeAgentId, type RuntimeProjectShortcut } from "../core";
import { runtimeProjectShortcutPreviewSchema } from "../core/api/shared";
import { isNodeError, type LockRequest, lockedFileSystem } from "../fs";
import { getProjectDirectoryPath, getProjectPinnedBranchesPath, getRuntimeHomePath } from "../state";
import { assertRuntimeWriteAdmission, withRuntimeWriteOperation } from "../state/runtime-write-admission.js";
import type { AudibleNotificationEvents, AudibleNotificationSuppressCurrentProject } from "./config-defaults";
import {
	DEFAULT_AUDIBLE_NOTIFICATION_EVENTS,
	DEFAULT_AUDIBLE_NOTIFICATION_SUPPRESS_CURRENT_PROJECT,
	DEFAULT_COMMIT_PROMPT_TEMPLATE,
	DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
	DEFAULT_WORKTREE_SYSTEM_PROMPT_TEMPLATE,
} from "./config-defaults";
import {
	buildSparseGlobalConfigPayload,
	type GlobalConfigFieldValues,
	normalizeGlobalConfigFields,
} from "./global-config-fields";
import {
	normalizeAgentId,
	normalizeAudibleNotificationEvents,
	normalizeAudibleNotificationSuppressCurrentProject,
	normalizePinnedBranches,
	normalizePromptTemplate,
	normalizeShortcutLabel,
	normalizeShortcuts,
	normalizeWorktreeSetupScript,
	PROMPT_SHORTCUTS_VERSION,
	type RuntimeGlobalConfigFileShape,
	type RuntimeProjectConfigFileShape,
} from "./runtime-config-normalizers";

// --- Constants ---

const CONFIG_FILENAME = "config.json";
const configLog = createTaggedLogger("runtime-config");

// --- Path resolution ---

interface RuntimeConfigPaths {
	globalConfigPath: string;
	projectConfigPath: string | null;
}

export function getRuntimeGlobalConfigPath(): string {
	return join(getRuntimeHomePath(), CONFIG_FILENAME);
}

export function getRuntimeProjectConfigPath(projectId: string): string {
	return join(getProjectDirectoryPath(projectId), CONFIG_FILENAME);
}

export function resolveRuntimeConfigPaths(projectId: string | null): RuntimeConfigPaths {
	const globalConfigPath = getRuntimeGlobalConfigPath();
	if (projectId === null) {
		return {
			globalConfigPath,
			projectConfigPath: null,
		};
	}

	return {
		globalConfigPath,
		projectConfigPath: getRuntimeProjectConfigPath(projectId),
	};
}

export function getRuntimeConfigLockRequests(projectId?: string | null): LockRequest[] {
	const paths = resolveRuntimeConfigPaths(projectId ?? null);
	const requests: LockRequest[] = [
		{
			path: paths.globalConfigPath,
			type: "file",
		},
	];
	if (paths.projectConfigPath) {
		requests.push({
			path: paths.projectConfigPath,
			type: "file",
		});
	}
	if (projectId) {
		requests.push({
			path: getProjectPinnedBranchesPath(projectId),
			type: "file",
		});
	}
	return requests;
}

// --- File read/write ---

type DamagedDocument = { status: "malformed" | "unreadable"; value: null; error: Error };
type ConfigDocument<T> =
	| { status: "missing"; value: null; error?: never }
	| { status: "loaded"; value: T; error?: never }
	| DamagedDocument;

// A Settings draft may still contain fallback values even after a manual repair.
// Do not automatically clear this guard when a later read would succeed: the
// runtime has no way to know which draft was based on the damaged file.
const blockedDocuments = new Map<string, DamagedDocument>();

function assertNotBlocked(path: string) {
	// Another reader may have detected damage since this save took its snapshot.
	const blocked = blockedDocuments.get(path);
	if (blocked) throw blocked.error;
}

export function getBlockedConfigScopes(projectId: string | null) {
	const { globalConfigPath, projectConfigPath } = resolveRuntimeConfigPaths(projectId);
	return {
		global: blockedDocuments.has(globalConfigPath),
		project: projectConfigPath !== null && blockedDocuments.has(projectConfigPath),
		pins: projectId !== null && blockedDocuments.has(getProjectPinnedBranchesPath(projectId)),
	};
}

function damagedDocument(path: string, status: DamagedDocument["status"]): DamagedDocument {
	// JSON parser messages can include private configuration text. Never log them.
	const recovery = status === "malformed" ? "Repair or restore the file" : "Check the file and its permissions";
	const message = `Quarterdeck state file ${relative(getRuntimeHomePath(), path)} is ${status}. ${recovery}, then restart Quarterdeck before saving changes.`;
	const blocked = { status, value: null, error: new Error(message) };
	blockedDocuments.set(path, blocked);
	configLog.warn(`${message} Using defaults for this file only.`);
	return blocked;
}

async function readConfigDocument<T>(path: string, root: "object" | "array"): Promise<ConfigDocument<T>> {
	const blocked = blockedDocuments.get(path);
	if (blocked) return blocked;
	let bytes: Buffer;
	try {
		bytes = await readFile(path);
	} catch (error) {
		if (isNodeError(error, "ENOENT")) {
			// A dangling link also yields ENOENT on read. Never replace it as a first-run file.
			try {
				await lstat(path);
			} catch (statError) {
				if (isNodeError(statError, "ENOENT")) return { status: "missing", value: null };
			}
		}
		return damagedDocument(path, "unreadable");
	}
	try {
		const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
		// Validate the document boundary only. Legacy fields still use the individual normalizers.
		if (value !== null && typeof value === "object" && Array.isArray(value) === (root === "array")) {
			return { status: "loaded", value: value as T };
		}
	} catch {
		// Invalid UTF-8 or JSON.
	}
	return damagedDocument(path, "malformed");
}

export async function writePinnedBranchesFile(files: RuntimeConfigFiles, pinnedBranches: string[]): Promise<void> {
	if (!files.projectId || !files.pins) return;
	const filePath = getProjectPinnedBranchesPath(files.projectId);
	assertNotBlocked(filePath);
	const normalized = normalizePinnedBranches(pinnedBranches);
	if (normalized.length === 0) {
		if (files.pins.status === "missing") return;
		await withRuntimeWriteOperation([filePath], async () => {
			assertRuntimeWriteAdmission(filePath);
			await rm(filePath, { force: true });
		});
		return;
	}
	if (JSON.stringify(files.pins.value) !== JSON.stringify(normalized)) {
		await lockedFileSystem.writeJsonFileAtomic(filePath, normalized, { lock: null });
	}
}

function hasOwnKey<T extends object>(value: T | null, key: keyof T): boolean {
	if (!value) {
		return false;
	}
	return Object.hasOwn(value, key);
}

export async function writeRuntimeGlobalConfigFile(
	files: RuntimeConfigFiles,
	config: Partial<GlobalConfigFieldValues> & {
		selectedAgentId?: RuntimeAgentId;
		selectedShortcutLabel?: string | null;
		promptShortcuts?: PromptShortcut[];
		hiddenDefaultPromptShortcuts?: string[];
		audibleNotificationEvents?: Partial<AudibleNotificationEvents>;
		audibleNotificationSuppressCurrentProject?: Partial<AudibleNotificationSuppressCurrentProject>;
		commitPromptTemplate?: string;
		openPrPromptTemplate?: string;
		worktreeSystemPromptTemplate?: string;
	},
): Promise<void> {
	const { globalConfigPath: configPath, global } = files;
	assertNotBlocked(configPath);
	const existing = global.value as Record<string, unknown> | null;

	const registryResolved = normalizeGlobalConfigFields(config as Record<string, unknown>);
	const payload: Record<string, unknown> = {
		...buildSparseGlobalConfigPayload(registryResolved, existing),
	};

	// selectedAgentId
	const selectedAgentId = config.selectedAgentId === undefined ? undefined : normalizeAgentId(config.selectedAgentId);
	const existingSelectedAgentId = hasOwnKey(existing as RuntimeGlobalConfigFileShape | null, "selectedAgentId")
		? normalizeAgentId((existing as RuntimeGlobalConfigFileShape | null)?.selectedAgentId)
		: undefined;
	if (selectedAgentId !== undefined) {
		if ((existing !== null && Object.hasOwn(existing, "selectedAgentId")) || selectedAgentId !== "claude") {
			payload.selectedAgentId = selectedAgentId;
		}
	} else if (existingSelectedAgentId !== undefined) {
		payload.selectedAgentId = existingSelectedAgentId;
	}

	// selectedShortcutLabel
	const selectedShortcutLabel =
		config.selectedShortcutLabel === undefined ? undefined : normalizeShortcutLabel(config.selectedShortcutLabel);
	const existingSelectedShortcutLabel = hasOwnKey(
		existing as RuntimeGlobalConfigFileShape | null,
		"selectedShortcutLabel",
	)
		? normalizeShortcutLabel((existing as RuntimeGlobalConfigFileShape | null)?.selectedShortcutLabel)
		: undefined;
	if (selectedShortcutLabel !== undefined) {
		if (selectedShortcutLabel) {
			payload.selectedShortcutLabel = selectedShortcutLabel;
		}
	} else if (existingSelectedShortcutLabel) {
		payload.selectedShortcutLabel = existingSelectedShortcutLabel;
	}

	// promptShortcuts
	if (config.promptShortcuts !== undefined) {
		payload.promptShortcuts = config.promptShortcuts;
		// New saves are user intent, even if a row exactly matches a retired default.
		payload.promptShortcutsVersion = PROMPT_SHORTCUTS_VERSION;
	} else if (existing !== null && Object.hasOwn(existing, "promptShortcuts")) {
		payload.promptShortcuts = existing.promptShortcuts;
		if (Object.hasOwn(existing, "promptShortcutsVersion")) {
			payload.promptShortcutsVersion = existing.promptShortcutsVersion;
		}
	}

	// hiddenDefaultPromptShortcuts
	const hiddenDefaults = config.hiddenDefaultPromptShortcuts ?? null;
	if (hiddenDefaults !== null && hiddenDefaults.length > 0) {
		payload.hiddenDefaultPromptShortcuts = hiddenDefaults;
	} else if (hiddenDefaults !== null && hiddenDefaults.length === 0) {
		// Explicitly empty → remove from disk (don't persist an empty array).
	} else if (existing !== null && Object.hasOwn(existing, "hiddenDefaultPromptShortcuts")) {
		payload.hiddenDefaultPromptShortcuts = (existing as RuntimeGlobalConfigFileShape).hiddenDefaultPromptShortcuts;
	}

	// commitPromptTemplate
	const commitPromptTemplate =
		config.commitPromptTemplate === undefined
			? DEFAULT_COMMIT_PROMPT_TEMPLATE
			: normalizePromptTemplate(config.commitPromptTemplate, DEFAULT_COMMIT_PROMPT_TEMPLATE);
	if (
		(existing !== null && Object.hasOwn(existing, "commitPromptTemplate")) ||
		commitPromptTemplate !== DEFAULT_COMMIT_PROMPT_TEMPLATE
	) {
		payload.commitPromptTemplate = commitPromptTemplate;
	}

	// openPrPromptTemplate
	const openPrPromptTemplate =
		config.openPrPromptTemplate === undefined
			? DEFAULT_OPEN_PR_PROMPT_TEMPLATE
			: normalizePromptTemplate(config.openPrPromptTemplate, DEFAULT_OPEN_PR_PROMPT_TEMPLATE);
	if (
		(existing !== null && Object.hasOwn(existing, "openPrPromptTemplate")) ||
		openPrPromptTemplate !== DEFAULT_OPEN_PR_PROMPT_TEMPLATE
	) {
		payload.openPrPromptTemplate = openPrPromptTemplate;
	}

	// worktreeSystemPromptTemplate
	const worktreeSystemPromptTemplate =
		config.worktreeSystemPromptTemplate === undefined
			? DEFAULT_WORKTREE_SYSTEM_PROMPT_TEMPLATE
			: normalizePromptTemplate(config.worktreeSystemPromptTemplate, DEFAULT_WORKTREE_SYSTEM_PROMPT_TEMPLATE);
	if (
		(existing !== null && Object.hasOwn(existing, "worktreeSystemPromptTemplate")) ||
		worktreeSystemPromptTemplate !== DEFAULT_WORKTREE_SYSTEM_PROMPT_TEMPLATE
	) {
		payload.worktreeSystemPromptTemplate = worktreeSystemPromptTemplate;
	}

	// audibleNotificationEvents
	const audibleNotificationEvents = normalizeAudibleNotificationEvents(
		config.audibleNotificationEvents ?? (existing as RuntimeGlobalConfigFileShape | null)?.audibleNotificationEvents,
	);
	if (
		(existing !== null && Object.hasOwn(existing, "audibleNotificationEvents")) ||
		audibleNotificationEvents.permission !== DEFAULT_AUDIBLE_NOTIFICATION_EVENTS.permission ||
		audibleNotificationEvents.review !== DEFAULT_AUDIBLE_NOTIFICATION_EVENTS.review ||
		audibleNotificationEvents.failure !== DEFAULT_AUDIBLE_NOTIFICATION_EVENTS.failure
	) {
		payload.audibleNotificationEvents = audibleNotificationEvents;
	}

	// audibleNotificationSuppressCurrentProject
	const audibleNotificationSuppressCurrentProject = normalizeAudibleNotificationSuppressCurrentProject(
		config.audibleNotificationSuppressCurrentProject ??
			(existing as RuntimeGlobalConfigFileShape | null)?.audibleNotificationSuppressCurrentProject,
	);
	if (
		(existing !== null && Object.hasOwn(existing, "audibleNotificationSuppressCurrentProject")) ||
		audibleNotificationSuppressCurrentProject.permission !==
			DEFAULT_AUDIBLE_NOTIFICATION_SUPPRESS_CURRENT_PROJECT.permission ||
		audibleNotificationSuppressCurrentProject.review !==
			DEFAULT_AUDIBLE_NOTIFICATION_SUPPRESS_CURRENT_PROJECT.review ||
		audibleNotificationSuppressCurrentProject.failure !==
			DEFAULT_AUDIBLE_NOTIFICATION_SUPPRESS_CURRENT_PROJECT.failure
	) {
		payload.audibleNotificationSuppressCurrentProject = audibleNotificationSuppressCurrentProject;
	}

	if (JSON.stringify(existing) !== JSON.stringify(payload)) {
		await lockedFileSystem.writeJsonFileAtomic(configPath, payload, { lock: null });
	}
}

export async function writeRuntimeProjectConfigFile(
	files: RuntimeConfigFiles,
	config: {
		shortcuts: RuntimeProjectShortcut[];
		defaultBaseRef?: string;
		defaultUseWorktree?: boolean;
		worktreeSetupScript?: string;
	},
): Promise<void> {
	const { projectConfigPath: configPath, project } = files;
	if (configPath) assertNotBlocked(configPath);
	const normalizedShortcuts = normalizeShortcuts(config.shortcuts);
	const normalizedBaseRef = typeof config.defaultBaseRef === "string" ? config.defaultBaseRef.trim() : "";
	const normalizedSetupScript = normalizeWorktreeSetupScript(config.worktreeSetupScript);
	const defaultUseWorktree = config.defaultUseWorktree !== false;
	if (!configPath) {
		if (normalizedShortcuts.length > 0) {
			throw new Error("Cannot save project shortcuts without a selected project.");
		}
		if (!defaultUseWorktree) {
			throw new Error("Cannot save a worktree default without a selected project.");
		}
		if (normalizedSetupScript) {
			throw new Error("Cannot save a worktree setup script without a selected project.");
		}
		return;
	}
	if (normalizedShortcuts.length === 0 && !normalizedBaseRef && !normalizedSetupScript && defaultUseWorktree) {
		if (project?.status === "missing") return;
		await withRuntimeWriteOperation([configPath], async () => {
			assertRuntimeWriteAdmission(configPath);
			await rm(configPath, { force: true });
		});
		return;
	}
	const payload: RuntimeProjectConfigFileShape = {};
	if (normalizedShortcuts.length > 0) {
		payload.shortcuts = normalizedShortcuts;
	}
	if (normalizedBaseRef) {
		payload.defaultBaseRef = normalizedBaseRef;
	}
	if (!defaultUseWorktree) {
		payload.defaultUseWorktree = false;
	}
	if (normalizedSetupScript) {
		payload.worktreeSetupScript = normalizedSetupScript;
	}
	if (JSON.stringify(project?.value) !== JSON.stringify(payload)) {
		await lockedFileSystem.writeJsonFileAtomic(configPath, payload, { lock: null });
	}
}

// --- Composite read helpers ---

export interface RuntimeConfigFiles extends RuntimeConfigPaths {
	projectId: string | null;
	global: ConfigDocument<RuntimeGlobalConfigFileShape>;
	project: ConfigDocument<RuntimeProjectConfigFileShape> | null;
	pins: ConfigDocument<string[]> | null;
}

export async function readRuntimeConfigFiles(projectId: string | null): Promise<RuntimeConfigFiles> {
	const { globalConfigPath, projectConfigPath } = resolveRuntimeConfigPaths(projectId);
	const global = await readConfigDocument<RuntimeGlobalConfigFileShape>(globalConfigPath, "object");
	const project = projectConfigPath
		? await readConfigDocument<RuntimeProjectConfigFileShape>(projectConfigPath, "object")
		: null;
	const pins = projectId ? await readConfigDocument<string[]>(getProjectPinnedBranchesPath(projectId), "array") : null;
	const projectConfig = project?.value;
	if (
		Array.isArray(projectConfig?.shortcuts) &&
		projectConfig.shortcuts.some(
			(shortcut) =>
				shortcut?.preview !== undefined && !runtimeProjectShortcutPreviewSchema.safeParse(shortcut.preview).success,
		)
	) {
		configLog.warn(
			"Invalid saved command preview configuration was ignored. Check the project’s Command shortcuts settings.",
		);
	}
	return { projectId, globalConfigPath, projectConfigPath, global, project, pins };
}
