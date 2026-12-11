// Pure normalization functions and state assembly for runtime config.
// No file I/O — all functions are deterministic and side-effect free.

import { hash } from "node:crypto";
import type { PromptShortcut, RuntimeAgentId, RuntimeProjectShortcut } from "../core";
import { isRuntimeAgentLaunchSupported } from "../core";
import {
	runtimeProjectShortcutIdSchema,
	runtimeProjectShortcutKindSchema,
	runtimeProjectShortcutPreviewSchema,
} from "../core/api/shared.js";
import type { AudibleNotificationEvents, AudibleNotificationSuppressCurrentProject } from "./config-defaults";
import {
	DEFAULT_AGENT_ID,
	DEFAULT_AUDIBLE_NOTIFICATION_EVENTS,
	DEFAULT_AUDIBLE_NOTIFICATION_SUPPRESS_CURRENT_PROJECT,
	DEFAULT_COMMIT_PROMPT_TEMPLATE,
	DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
	DEFAULT_PROMPT_SHORTCUTS,
	DEFAULT_SQUASH_MERGE_PROMPT_TEMPLATE,
	DEFAULT_WORKTREE_SYSTEM_PROMPT_TEMPLATE,
} from "./config-defaults";
import {
	extractGlobalConfigFields,
	type GlobalConfigFieldValues,
	normalizeGlobalConfigFields,
} from "./global-config-fields";

// --- On-disk JSON shapes ---

interface AudibleNotificationEventsShape {
	permission?: boolean;
	review?: boolean;
	failure?: boolean;
}

export interface RuntimeGlobalConfigFileShape extends Partial<GlobalConfigFieldValues> {
	selectedAgentId?: RuntimeAgentId;
	selectedShortcutLabel?: string;
	promptShortcuts?: Array<{ label: string; prompt: string }>;
	promptShortcutsVersion?: number;
	hiddenDefaultPromptShortcuts?: string[];
	audibleNotificationEvents?: AudibleNotificationEventsShape;
	audibleNotificationSuppressCurrentProject?: AudibleNotificationEventsShape;
	commitPromptTemplate?: string;
	openPrPromptTemplate?: string;
	worktreeSystemPromptTemplate?: string;
}

export interface RuntimeProjectConfigFileShape {
	shortcuts?: RuntimeProjectShortcut[];
	defaultBaseRef?: string;
	defaultUseWorktree?: boolean;
	worktreeSetupScript?: string;
}

// --- Resolved config state ---

export interface RuntimeConfigState extends GlobalConfigFieldValues {
	globalConfigPath: string;
	projectConfigPath: string | null;
	selectedAgentId: RuntimeAgentId;
	selectedShortcutLabel: string | null;
	audibleNotificationEvents: AudibleNotificationEvents;
	audibleNotificationSuppressCurrentProject: AudibleNotificationSuppressCurrentProject;
	shortcuts: RuntimeProjectShortcut[];
	pinnedBranches: string[];
	defaultBaseRef: string;
	defaultUseWorktree: boolean;
	worktreeSetupScript: string;
	promptShortcuts: PromptShortcut[];
	hiddenDefaultPromptShortcuts: string[];
	commitPromptTemplate: string;
	openPrPromptTemplate: string;
	worktreeSystemPromptTemplate: string;
	commitPromptTemplateDefault: string;
	openPrPromptTemplateDefault: string;
	worktreeSystemPromptTemplateDefault: string;
}

// --- Partial update input ---

export interface RuntimeConfigUpdateInput extends Partial<GlobalConfigFieldValues> {
	selectedAgentId?: RuntimeAgentId;
	selectedShortcutLabel?: string | null;
	audibleNotificationEvents?: AudibleNotificationEventsShape;
	audibleNotificationSuppressCurrentProject?: AudibleNotificationEventsShape;
	shortcuts?: RuntimeProjectShortcut[];
	pinnedBranches?: string[];
	defaultBaseRef?: string;
	defaultUseWorktree?: boolean;
	worktreeSetupScript?: string;
	promptShortcuts?: PromptShortcut[];
	hiddenDefaultPromptShortcuts?: string[];
	commitPromptTemplate?: string;
	openPrPromptTemplate?: string;
	worktreeSystemPromptTemplate?: string;
}

// --- Constants ---

export const AUTO_SELECT_AGENT_PRIORITY: readonly RuntimeAgentId[] = ["claude", "codex", "pi"];

/** Assembled defaults for test fixtures — not used in production paths. */
export const DEFAULT_RUNTIME_CONFIG_STATE: RuntimeConfigState = {
	globalConfigPath: "",
	projectConfigPath: null,
	...extractGlobalConfigFields(normalizeGlobalConfigFields(null)),
	selectedAgentId: DEFAULT_AGENT_ID,
	selectedShortcutLabel: null,
	audibleNotificationEvents: { ...DEFAULT_AUDIBLE_NOTIFICATION_EVENTS },
	audibleNotificationSuppressCurrentProject: { ...DEFAULT_AUDIBLE_NOTIFICATION_SUPPRESS_CURRENT_PROJECT },
	shortcuts: [],
	pinnedBranches: [],
	defaultBaseRef: "",
	defaultUseWorktree: true,
	worktreeSetupScript: "",
	promptShortcuts: [],
	hiddenDefaultPromptShortcuts: [],
	commitPromptTemplate: DEFAULT_COMMIT_PROMPT_TEMPLATE,
	openPrPromptTemplate: DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
	worktreeSystemPromptTemplate: DEFAULT_WORKTREE_SYSTEM_PROMPT_TEMPLATE,
	commitPromptTemplateDefault: DEFAULT_COMMIT_PROMPT_TEMPLATE,
	openPrPromptTemplateDefault: DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
	worktreeSystemPromptTemplateDefault: DEFAULT_WORKTREE_SYSTEM_PROMPT_TEMPLATE,
};

// --- Normalizers ---

/** Preserve shell syntax, including meaningful heredoc whitespace. */
export function normalizeWorktreeSetupScript(value: unknown): string {
	return typeof value === "string" && value.trim().length > 0 ? value : "";
}

export function normalizeAgentId(agentId: RuntimeAgentId | string | null | undefined): RuntimeAgentId {
	if (typeof agentId === "string" && isRuntimeAgentLaunchSupported(agentId)) {
		return agentId;
	}
	return DEFAULT_AGENT_ID;
}

export function normalizeShortcutLabel(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const normalized = value.trim();
	return normalized.length > 0 ? normalized : null;
}

function normalizeShortcut(
	shortcut: RuntimeProjectShortcut,
	rejectInvalidPreview: boolean,
): RuntimeProjectShortcut | null {
	if (!shortcut || typeof shortcut !== "object") {
		return null;
	}
	const preview =
		shortcut.preview === undefined ? undefined : runtimeProjectShortcutPreviewSchema.safeParse(shortcut.preview);
	if (rejectInvalidPreview && preview && !preview.success) throw preview.error;

	const label = typeof shortcut.label === "string" ? shortcut.label.trim() : "";
	const command = typeof shortcut.command === "string" ? shortcut.command.trim() : "";
	const icon = typeof shortcut.icon === "string" ? shortcut.icon.trim() : "";

	if (!label || !command) {
		return null;
	}

	const id = shortcut.id === undefined ? undefined : runtimeProjectShortcutIdSchema.safeParse(shortcut.id);
	const kind = shortcut.kind === undefined ? undefined : runtimeProjectShortcutKindSchema.safeParse(shortcut.kind);
	return {
		label,
		command,
		icon: icon || undefined,
		...(id?.success ? { id: id.data } : {}),
		...(kind?.success ? { kind: kind.data } : {}),
		...(preview?.success ? { preview: preview.data } : {}),
	};
}

export function normalizeShortcuts(
	shortcuts: RuntimeProjectShortcut[] | null | undefined,
	{ rejectInvalidPreview = false }: { rejectInvalidPreview?: boolean } = {},
): RuntimeProjectShortcut[] {
	if (!Array.isArray(shortcuts)) {
		return [];
	}
	const normalized = shortcuts.flatMap((shortcut) => {
		const parsed = normalizeShortcut(shortcut, rejectInvalidPreview);
		return parsed ? [parsed] : [];
	});
	// Reserve all explicit IDs first. Identical legacy rows and accidentally copied IDs
	// still get unique identities; legacy rows retain the same IDs across read-only loads.
	const reserved = new Set(normalized.flatMap(({ id }) => (id === undefined ? [] : [id])));
	const seen = new Set<string>();
	const nextSuffixByBase = new Map<string, number>();
	return normalized.map((shortcut) => {
		if (shortcut.id && !seen.has(shortcut.id)) {
			seen.add(shortcut.id);
			return shortcut;
		}
		const base = `legacy-${hash("sha256", JSON.stringify([shortcut.label, shortcut.command, shortcut.icon]))}`;
		let suffix = nextSuffixByBase.get(base) ?? 1;
		let id: string;
		do {
			id = suffix === 1 ? base : `${base}-${suffix}`;
			suffix += 1;
		} while (reserved.has(id));
		nextSuffixByBase.set(base, suffix);
		reserved.add(id);
		return { ...shortcut, id };
	});
}

export function normalizePinnedBranches(value: unknown): string[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const result: string[] = [];
	for (const item of value) {
		if (typeof item === "string") {
			const trimmed = item.trim();
			if (trimmed) {
				result.push(trimmed);
			}
		}
	}
	return [...new Set(result)];
}

export function normalizePromptTemplate(value: unknown, fallback: string): string {
	if (typeof value !== "string") {
		return fallback;
	}
	const normalized = value.trim();
	return normalized.length > 0 ? value : fallback;
}

export function normalizeAudibleNotificationEvents(
	value: AudibleNotificationEventsShape | null | undefined,
): AudibleNotificationEvents {
	return {
		permission:
			typeof value?.permission === "boolean" ? value.permission : DEFAULT_AUDIBLE_NOTIFICATION_EVENTS.permission,
		review: typeof value?.review === "boolean" ? value.review : DEFAULT_AUDIBLE_NOTIFICATION_EVENTS.review,
		failure: typeof value?.failure === "boolean" ? value.failure : DEFAULT_AUDIBLE_NOTIFICATION_EVENTS.failure,
	};
}

export function normalizeAudibleNotificationSuppressCurrentProject(
	value: AudibleNotificationEventsShape | null | undefined,
): AudibleNotificationSuppressCurrentProject {
	return {
		permission:
			typeof value?.permission === "boolean"
				? value.permission
				: DEFAULT_AUDIBLE_NOTIFICATION_SUPPRESS_CURRENT_PROJECT.permission,
		review:
			typeof value?.review === "boolean"
				? value.review
				: DEFAULT_AUDIBLE_NOTIFICATION_SUPPRESS_CURRENT_PROJECT.review,
		failure:
			typeof value?.failure === "boolean"
				? value.failure
				: DEFAULT_AUDIBLE_NOTIFICATION_SUPPRESS_CURRENT_PROJECT.failure,
	};
}

export function normalizeHiddenDefaultPromptShortcuts(raw: unknown): string[] {
	if (!Array.isArray(raw)) {
		return [];
	}
	const result: string[] = [];
	for (const item of raw) {
		if (typeof item === "string") {
			const key = item.trim().toLowerCase();
			// Commit no longer has a built-in prompt to hide.
			if (key && key !== "commit") {
				result.push(key);
			}
		}
	}
	return result;
}

export const PROMPT_SHORTCUTS_VERSION = 1;

// SHA-256 of the complete old built-in prompts. Match the whole prompt rather than a
// recognizable excerpt so a user edit to an otherwise stock prompt survives upgrades.
const RETIRED_COMMIT_PROMPT_HASH = "0d93f8becf8026bff2d98d7ef16e00018878bc62474c8482dbd4d993ee52b46a";
const LEGACY_SQUASH_MERGE_PROMPT_HASHES = new Set([
	"a8147b0c77902693eb085863675ce947220cf2d60d1da03418623b0b66e5c819", // Portable worktree detection (4b53decf)
	"27b61fd0c85391d7c7bbcb59acadff877169971c0b5b6b4fe89b96c8c7565cb5", // Unix-only worktree detection (6b636b8d)
	"1103a0ea24a6c2734a0f1aa20c6212b24e5ef2ad0475f2eafa6ac37088516c39", // Original workflow (f3f0039d)
]);

export function normalizePromptShortcuts(
	shortcuts: Array<{ label: string; prompt: string }> | null | undefined,
	hiddenDefaults?: string[] | null,
	migrateLegacyDefaults = false,
): PromptShortcut[] {
	const hidden = new Set(normalizeHiddenDefaultPromptShortcuts(hiddenDefaults));
	const savedShortcuts: PromptShortcut[] = [];
	for (const shortcut of Array.isArray(shortcuts) ? shortcuts : []) {
		if (!shortcut || typeof shortcut !== "object") {
			continue;
		}
		const label = typeof shortcut.label === "string" ? shortcut.label.trim() : "";
		let prompt = typeof shortcut.prompt === "string" ? shortcut.prompt.trim() : "";
		if (!label || !prompt) continue;
		if (migrateLegacyDefaults) {
			if (label === "Commit" && hash("sha256", prompt) === RETIRED_COMMIT_PROMPT_HASH) continue;
			if (label === "Squash Merge" && LEGACY_SQUASH_MERGE_PROMPT_HASHES.has(hash("sha256", prompt))) {
				prompt = DEFAULT_SQUASH_MERGE_PROMPT_TEMPLATE;
			}
		}
		savedShortcuts.push({ label, prompt });
	}

	const savedLabels = new Set(savedShortcuts.map((s) => s.label.toLowerCase()));
	const missingDefaults = DEFAULT_PROMPT_SHORTCUTS.filter((shortcut) => {
		const key = shortcut.label.toLowerCase();
		return !hidden.has(key) && !savedLabels.has(key);
	});

	return [...savedShortcuts, ...missingDefaults.map((shortcut) => ({ ...shortcut }))];
}

export function pickBestInstalledAgentIdFromDetected(detectedCommands: readonly string[]): RuntimeAgentId | null {
	const detected = new Set(detectedCommands);
	for (const agentId of AUTO_SELECT_AGENT_PRIORITY) {
		if (detected.has(agentId)) {
			return agentId;
		}
	}
	return null;
}

// --- State assembly ---

export function toRuntimeConfigState({
	globalConfigPath,
	projectConfigPath,
	globalConfig,
	projectConfig,
	pinnedBranches,
}: {
	globalConfigPath: string;
	projectConfigPath: string | null;
	globalConfig: RuntimeGlobalConfigFileShape | null;
	projectConfig: RuntimeProjectConfigFileShape | null;
	pinnedBranches?: string[];
}): RuntimeConfigState {
	const fields = normalizeGlobalConfigFields(globalConfig as Record<string, unknown> | null);
	const rawDefaultBaseRef = projectConfig?.defaultBaseRef;
	return {
		...fields,
		globalConfigPath,
		projectConfigPath,
		selectedAgentId: normalizeAgentId(globalConfig?.selectedAgentId),
		selectedShortcutLabel: normalizeShortcutLabel(globalConfig?.selectedShortcutLabel),
		audibleNotificationEvents: normalizeAudibleNotificationEvents(globalConfig?.audibleNotificationEvents),
		audibleNotificationSuppressCurrentProject: normalizeAudibleNotificationSuppressCurrentProject(
			globalConfig?.audibleNotificationSuppressCurrentProject,
		),
		shortcuts: normalizeShortcuts(projectConfig?.shortcuts),
		pinnedBranches: normalizePinnedBranches(pinnedBranches),
		defaultBaseRef: typeof rawDefaultBaseRef === "string" ? rawDefaultBaseRef.trim() : "",
		defaultUseWorktree: projectConfig?.defaultUseWorktree !== false,
		worktreeSetupScript: normalizeWorktreeSetupScript(projectConfig?.worktreeSetupScript),
		hiddenDefaultPromptShortcuts: normalizeHiddenDefaultPromptShortcuts(globalConfig?.hiddenDefaultPromptShortcuts),
		promptShortcuts: normalizePromptShortcuts(
			globalConfig?.promptShortcuts,
			globalConfig?.hiddenDefaultPromptShortcuts,
			globalConfig?.promptShortcutsVersion === undefined,
		),
		commitPromptTemplate: normalizePromptTemplate(globalConfig?.commitPromptTemplate, DEFAULT_COMMIT_PROMPT_TEMPLATE),
		openPrPromptTemplate: normalizePromptTemplate(
			globalConfig?.openPrPromptTemplate,
			DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
		),
		worktreeSystemPromptTemplate: normalizePromptTemplate(
			globalConfig?.worktreeSystemPromptTemplate,
			DEFAULT_WORKTREE_SYSTEM_PROMPT_TEMPLATE,
		),
		commitPromptTemplateDefault: DEFAULT_COMMIT_PROMPT_TEMPLATE,
		openPrPromptTemplateDefault: DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
		worktreeSystemPromptTemplateDefault: DEFAULT_WORKTREE_SYSTEM_PROMPT_TEMPLATE,
	};
}

export function createRuntimeConfigStateFromValues(
	input: GlobalConfigFieldValues & {
		globalConfigPath: string;
		projectConfigPath: string | null;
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
): RuntimeConfigState {
	const fields = normalizeGlobalConfigFields(input as Record<string, unknown>);
	return {
		...fields,
		globalConfigPath: input.globalConfigPath,
		projectConfigPath: input.projectConfigPath,
		selectedAgentId: normalizeAgentId(input.selectedAgentId),
		selectedShortcutLabel: normalizeShortcutLabel(input.selectedShortcutLabel),
		audibleNotificationEvents: normalizeAudibleNotificationEvents(input.audibleNotificationEvents),
		audibleNotificationSuppressCurrentProject: normalizeAudibleNotificationSuppressCurrentProject(
			input.audibleNotificationSuppressCurrentProject,
		),
		shortcuts: normalizeShortcuts(input.shortcuts),
		pinnedBranches: normalizePinnedBranches(input.pinnedBranches),
		defaultBaseRef: typeof input.defaultBaseRef === "string" ? input.defaultBaseRef.trim() : "",
		defaultUseWorktree: input.defaultUseWorktree !== false,
		worktreeSetupScript: normalizeWorktreeSetupScript(input.worktreeSetupScript),
		hiddenDefaultPromptShortcuts: normalizeHiddenDefaultPromptShortcuts(input.hiddenDefaultPromptShortcuts),
		promptShortcuts: normalizePromptShortcuts(input.promptShortcuts, input.hiddenDefaultPromptShortcuts),
		commitPromptTemplate: normalizePromptTemplate(input.commitPromptTemplate, DEFAULT_COMMIT_PROMPT_TEMPLATE),
		openPrPromptTemplate: normalizePromptTemplate(input.openPrPromptTemplate, DEFAULT_OPEN_PR_PROMPT_TEMPLATE),
		worktreeSystemPromptTemplate: normalizePromptTemplate(
			input.worktreeSystemPromptTemplate,
			DEFAULT_WORKTREE_SYSTEM_PROMPT_TEMPLATE,
		),
		commitPromptTemplateDefault: DEFAULT_COMMIT_PROMPT_TEMPLATE,
		openPrPromptTemplateDefault: DEFAULT_OPEN_PR_PROMPT_TEMPLATE,
		worktreeSystemPromptTemplateDefault: DEFAULT_WORKTREE_SYSTEM_PROMPT_TEMPLATE,
	};
}

export function toGlobalRuntimeConfigState(current: RuntimeConfigState): RuntimeConfigState {
	return createRuntimeConfigStateFromValues({
		...extractGlobalConfigFields(current),
		globalConfigPath: current.globalConfigPath,
		projectConfigPath: null,
		selectedAgentId: current.selectedAgentId,
		selectedShortcutLabel: current.selectedShortcutLabel,
		commitPromptTemplate: current.commitPromptTemplate,
		openPrPromptTemplate: current.openPrPromptTemplate,
		worktreeSystemPromptTemplate: current.worktreeSystemPromptTemplate,
		audibleNotificationEvents: current.audibleNotificationEvents,
		audibleNotificationSuppressCurrentProject: current.audibleNotificationSuppressCurrentProject,
		shortcuts: [],
		pinnedBranches: [],
		defaultBaseRef: "",
		defaultUseWorktree: true,
		worktreeSetupScript: "",
		promptShortcuts: current.promptShortcuts,
		hiddenDefaultPromptShortcuts: current.hiddenDefaultPromptShortcuts,
	});
}
