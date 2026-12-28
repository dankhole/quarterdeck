/**
 * Pure domain logic for the settings form (type, initial values, equality).
 *
 * No React imports — types and functions here are plain TS. The companion
 * hook (`use-settings-form.ts`) handles React state and effects.
 */

import { CONFIG_DEFAULTS } from "@runtime-config-defaults";
import { runtimeProjectShortcutPreviewSchema } from "@runtime-contract";
import { areRuntimeProjectShortcutsEqual, getChangedProjectShortcutLabelError } from "@runtime-shortcuts";
import type { RuntimeConfigResponse, RuntimeProjectShortcut } from "@/runtime/types";

// ---------------------------------------------------------------------------
// Form values type — the set of fields managed by the save/dirty/reset cycle
// ---------------------------------------------------------------------------

export interface SettingsFormValues {
	workEnabled: boolean;
	shellAutoRestartEnabled: boolean;
	claudeLaunchPermissionMode: RuntimeConfigResponse["claudeLaunchPermissionMode"];
	codexApprovalsReviewer: RuntimeConfigResponse["codexApprovalsReviewer"];
	lowerAgentProcessPriority: boolean;
	terminalFontWeight: number;
	fileEditorAutosaveMode: RuntimeConfigResponse["fileEditorAutosaveMode"];
	codeNavigationEnabled: boolean;
	showGeneratedWorktrees: boolean;
	groupBranchesByFolder: boolean;
	lspServers: RuntimeConfigResponse["lspServers"];
	audibleNotificationsEnabled: boolean;
	audibleNotificationVolume: number;
	audibleNotificationEvents: {
		permission: boolean;
		review: boolean;
		failure: boolean;
	};
	audibleNotificationsOnlyWhenHidden: boolean;
	audibleNotificationSuppressCurrentProject: {
		permission: boolean;
		review: boolean;
		failure: boolean;
	};
	worktreeSystemPromptTemplate: string;
	shortcuts: RuntimeProjectShortcut[];
	worktreeSetupScript: string;
	defaultUseWorktree: boolean;
}

export type SettingsSaveScope = "global" | "project";

/** Every main-form field declares its persistence scope, including future additions. */
const FIELD_SCOPES = {
	workEnabled: "global",
	shellAutoRestartEnabled: "global",
	claudeLaunchPermissionMode: "global",
	codexApprovalsReviewer: "global",
	lowerAgentProcessPriority: "global",
	terminalFontWeight: "global",
	fileEditorAutosaveMode: "global",
	codeNavigationEnabled: "global",
	showGeneratedWorktrees: "global",
	groupBranchesByFolder: "global",
	lspServers: "global",
	audibleNotificationsEnabled: "global",
	audibleNotificationVolume: "global",
	audibleNotificationEvents: "global",
	audibleNotificationsOnlyWhenHidden: "global",
	audibleNotificationSuppressCurrentProject: "global",
	worktreeSystemPromptTemplate: "global",
	shortcuts: "project",
	worktreeSetupScript: "project",
	defaultUseWorktree: "project",
} as const satisfies Record<keyof SettingsFormValues, SettingsSaveScope>;

function changedFields(current: SettingsFormValues, initial: SettingsFormValues) {
	return (Object.keys(FIELD_SCOPES) as Array<keyof SettingsFormValues>).filter(
		(key) => !areSettingsFieldValuesEqual(key, current, initial),
	);
}

export function getChangedSettingsScopes(
	current: SettingsFormValues,
	initial: SettingsFormValues,
): SettingsSaveScope[] {
	const changed = new Set(changedFields(current, initial).map((key) => FIELD_SCOPES[key]));
	return (["global", "project"] as const).filter((scope) => changed.has(scope));
}

export function getProjectShortcutSaveError(
	shortcuts: RuntimeProjectShortcut[],
	previous: RuntimeProjectShortcut[] = [],
): string | null {
	const labelError = getChangedProjectShortcutLabelError(shortcuts, previous);
	if (labelError) return labelError;
	for (const [index, shortcut] of shortcuts.entries()) {
		const name = shortcut.label.trim() || `Command shortcut ${index + 1}`;
		if (!shortcut.command.trim()) return `${name}: enter a shell command.`;
		if (shortcut.preview) {
			const preview = runtimeProjectShortcutPreviewSchema.safeParse(shortcut.preview);
			if (!preview.success) {
				return preview.error.issues[0]?.path[0] === "port"
					? `${name}: enter a preview port from 1 to 65535.`
					: `${name}: enter a local preview path such as /dashboard, not a URL.`;
			}
		}
	}
	return null;
}

/** Never resubmit untouched settings, even within a dirty destination. */
export function buildSettingsSaveRequest(
	fields: SettingsFormValues,
	initial: SettingsFormValues,
	hasProject: boolean,
): Partial<SettingsFormValues> {
	const updates: Partial<SettingsFormValues> = {};
	for (const key of changedFields(fields, initial)) {
		if (hasProject || FIELD_SCOPES[key] === "global") Object.assign(updates, { [key]: fields[key] });
	}
	return updates;
}

// The main form never writes pinned branches, so this is its only partial commit.
// Match the runtime's recovery instructions exactly; arbitrary transport, validation
// and filesystem errors can contain private paths or configuration text.
const PARTIAL_SAVE =
	"Settings partially saved: global settings. Could not save project settings. Retry to save the remaining changes.";

export function describeSettingsSaveFailure(error: unknown, projectId: string | null) {
	const message = error instanceof Error ? error.message : null;
	if (message === PARTIAL_SAVE) return { globalsSaved: true, message };
	const paths = ["config.json"];
	if (projectId) paths.push(`projects/${projectId}/config.json`, `projects\\${projectId}\\config.json`);
	for (const path of paths) {
		if (
			message ===
				`Quarterdeck state file ${path} is malformed. Repair or restore the file, then restart Quarterdeck before saving changes.` ||
			message ===
				`Quarterdeck state file ${path} is unreadable. Check the file and its permissions, then restart Quarterdeck before saving changes.`
		) {
			return { globalsSaved: false, message };
		}
	}
	return { globalsSaved: false, message: "Could not save runtime settings. Check runtime logs and try again." };
}

// ---------------------------------------------------------------------------
// Initial values — the single place where config-to-form mapping lives
// ---------------------------------------------------------------------------

export function resolveInitialValues(config: RuntimeConfigResponse | null): SettingsFormValues {
	return {
		workEnabled: config?.workEnabled ?? CONFIG_DEFAULTS.workEnabled,
		shellAutoRestartEnabled: config?.shellAutoRestartEnabled ?? CONFIG_DEFAULTS.shellAutoRestartEnabled,
		claudeLaunchPermissionMode: config?.claudeLaunchPermissionMode ?? CONFIG_DEFAULTS.claudeLaunchPermissionMode,
		codexApprovalsReviewer: config?.codexApprovalsReviewer ?? CONFIG_DEFAULTS.codexApprovalsReviewer,
		lowerAgentProcessPriority: config?.lowerAgentProcessPriority ?? CONFIG_DEFAULTS.lowerAgentProcessPriority,
		terminalFontWeight: config?.terminalFontWeight ?? CONFIG_DEFAULTS.terminalFontWeight,
		fileEditorAutosaveMode: config?.fileEditorAutosaveMode ?? CONFIG_DEFAULTS.fileEditorAutosaveMode,
		codeNavigationEnabled: config?.codeNavigationEnabled ?? CONFIG_DEFAULTS.codeNavigationEnabled,
		showGeneratedWorktrees: config?.showGeneratedWorktrees ?? CONFIG_DEFAULTS.showGeneratedWorktrees,
		groupBranchesByFolder: config?.groupBranchesByFolder ?? CONFIG_DEFAULTS.groupBranchesByFolder,
		lspServers: config?.lspServers ?? CONFIG_DEFAULTS.lspServers,
		audibleNotificationsEnabled: config?.audibleNotificationsEnabled ?? CONFIG_DEFAULTS.audibleNotificationsEnabled,
		audibleNotificationVolume: config?.audibleNotificationVolume ?? CONFIG_DEFAULTS.audibleNotificationVolume,
		audibleNotificationEvents: config?.audibleNotificationEvents ?? {
			...CONFIG_DEFAULTS.audibleNotificationEvents,
		},
		audibleNotificationsOnlyWhenHidden:
			config?.audibleNotificationsOnlyWhenHidden ?? CONFIG_DEFAULTS.audibleNotificationsOnlyWhenHidden,
		audibleNotificationSuppressCurrentProject: config?.audibleNotificationSuppressCurrentProject ?? {
			...CONFIG_DEFAULTS.audibleNotificationSuppressCurrentProject,
		},
		worktreeSystemPromptTemplate: config?.worktreeSystemPromptTemplate ?? "",
		shortcuts: config?.shortcuts ?? [],
		worktreeSetupScript: config?.worktreeSetupScript ?? CONFIG_DEFAULTS.worktreeSetupScript,
		defaultUseWorktree: config?.defaultUseWorktree ?? true,
	};
}

// ---------------------------------------------------------------------------
// Equality — shared by scope indicators, dirty checks, and server reconciliation
// ---------------------------------------------------------------------------

function areSettingsFieldValuesEqual(
	key: keyof SettingsFormValues,
	a: SettingsFormValues,
	b: SettingsFormValues,
): boolean {
	switch (key) {
		case "shortcuts":
			return areRuntimeProjectShortcutsEqual(a.shortcuts, b.shortcuts);
		case "lspServers":
			return JSON.stringify(a.lspServers) === JSON.stringify(b.lspServers);
		case "audibleNotificationEvents":
		case "audibleNotificationSuppressCurrentProject":
			return (
				a[key].permission === b[key].permission &&
				a[key].review === b[key].review &&
				a[key].failure === b[key].failure
			);
		default:
			return a[key] === b[key];
	}
}

/** Reconcile server changes while preserving fields edited in an open form. */
export function reconcileSettingsFormValues(
	current: SettingsFormValues,
	previous: SettingsFormValues,
	next: SettingsFormValues,
): SettingsFormValues {
	const result = { ...next };
	for (const key of Object.keys(current) as Array<keyof SettingsFormValues>) {
		if (!areSettingsFieldValuesEqual(key, current, previous)) {
			Object.assign(result, { [key]: current[key] });
		}
	}
	return result;
}
