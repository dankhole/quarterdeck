import { z } from "zod";
import { CLAUDE_LAUNCH_PERMISSION_MODES } from "./claude-permissions.js";
import { lspServersSchema } from "./code-navigation.js";
import { CODEX_APPROVALS_REVIEWERS } from "./codex-approvals.js";
import { runtimeCapabilitiesSchema, runtimeOpenTargetPlatformSchema } from "./host-integrations.js";
import { promptShortcutSchema, runtimeAgentIdSchema, runtimeProjectShortcutSchema } from "./shared.js";

export const runtimeAgentInstallStatusSchema = z.enum(["installed", "upgrade_required", "missing"]);
export type RuntimeAgentInstallStatus = z.infer<typeof runtimeAgentInstallStatusSchema>;
export const runtimeAgentAvailabilityReasonSchema = z.enum([
	"installed",
	"missing",
	"unsupported_version",
	"feature_missing",
	"probe_timeout",
	"probe_failed",
]);
export type RuntimeAgentAvailabilityReason = z.infer<typeof runtimeAgentAvailabilityReasonSchema>;
export const runtimeAgentDefinitionSchema = z.object({
	id: runtimeAgentIdSchema,
	label: z.string(),
	binary: z.string(),
	command: z.string(),
	defaultArgs: z.array(z.string()),
	status: runtimeAgentInstallStatusSchema,
	// Older runtimes only report the coarse install status. Never infer the reason from translated text.
	availabilityReason: runtimeAgentAvailabilityReasonSchema.optional(),
	statusMessage: z.string().nullable(),
	detectedVersion: z.string().nullable().optional(),
	requiredVersion: z.string().nullable().optional(),
	installed: z.boolean(),
	configured: z.boolean(),
});
export type RuntimeAgentDefinition = z.infer<typeof runtimeAgentDefinitionSchema>;

export const codexApprovalsReviewerSchema = z.enum(CODEX_APPROVALS_REVIEWERS);
export const claudeLaunchPermissionModeSchema = z.enum(CLAUDE_LAUNCH_PERMISSION_MODES);

export const runtimeConfigResponseSchema = z.object({
	selectedAgentId: runtimeAgentIdSchema,
	runtimePlatform: runtimeOpenTargetPlatformSchema,
	runtimeCapabilities: runtimeCapabilitiesSchema,
	selectedShortcutLabel: z.string().nullable(),
	debugModeEnabled: z.boolean().optional(),
	effectiveCommand: z.string().nullable(),
	globalConfigPath: z.string(),
	projectConfigPath: z.string().nullable(),
	readyForReviewNotificationsEnabled: z.boolean(),
	shellAutoRestartEnabled: z.boolean(),
	audibleNotificationsEnabled: z.boolean(),
	audibleNotificationVolume: z.number().min(0).max(1),
	audibleNotificationEvents: z.object({
		permission: z.boolean(),
		review: z.boolean(),
		failure: z.boolean(),
	}),
	audibleNotificationsOnlyWhenHidden: z.boolean(),
	audibleNotificationSuppressCurrentProject: z.object({
		permission: z.boolean(),
		review: z.boolean(),
		failure: z.boolean(),
	}),
	commitPromptTemplate: z.string(),
	openPrPromptTemplate: z.string(),
	worktreeSystemPromptTemplate: z.string(),
	commitPromptTemplateDefault: z.string(),
	openPrPromptTemplateDefault: z.string(),
	worktreeSystemPromptTemplateDefault: z.string(),
	detectedCommands: z.array(z.string()),
	agents: z.array(runtimeAgentDefinitionSchema),
	shortcuts: z.array(runtimeProjectShortcutSchema),
	pinnedBranches: z.array(z.string()),
	promptShortcuts: z.array(promptShortcutSchema),
	hiddenDefaultPromptShortcuts: z.array(z.string()),
	claudeLaunchPermissionMode: claudeLaunchPermissionModeSchema,
	codexApprovalsReviewer: codexApprovalsReviewerSchema,
	lowerAgentProcessPriority: z.boolean(),
	terminalFontWeight: z.number(),
	logLevel: z.enum(["debug", "info", "warn", "error"]),
	fileEditorAutosaveMode: z.enum(["off", "delay", "focus"]),
	codeNavigationEnabled: z.boolean(),
	workEnabled: z.boolean().default(false),
	showGeneratedWorktrees: z.boolean(),
	groupBranchesByFolder: z.boolean(),
	lspServers: lspServersSchema,
	defaultBaseRef: z.string(),
	defaultUseWorktree: z.boolean().optional(),
	worktreeSetupScript: z.string(),
	backupIntervalMinutes: z.number(),
	/** The optional OpenAI-compatible gateway is configured. */
	llmConfigured: z.boolean(),
	/** Codex or the gateway can be attempted for branch names and other helper text. */
	textGenerationAvailable: z.boolean(),
});
export type RuntimeConfigResponse = z.infer<typeof runtimeConfigResponseSchema>;

export const runtimeConfigSaveRequestSchema = z.object({
	selectedAgentId: runtimeAgentIdSchema.optional(),
	selectedShortcutLabel: z.string().nullable().optional(),
	shortcuts: z.array(runtimeProjectShortcutSchema).optional(),
	pinnedBranches: z.array(z.string()).optional(),
	promptShortcuts: z.array(promptShortcutSchema).optional(),
	hiddenDefaultPromptShortcuts: z.array(z.string()).optional(),
	readyForReviewNotificationsEnabled: z.boolean().optional(),
	shellAutoRestartEnabled: z.boolean().optional(),
	commitPromptTemplate: z.string().optional(),
	openPrPromptTemplate: z.string().optional(),
	worktreeSystemPromptTemplate: z.string().optional(),
	audibleNotificationsEnabled: z.boolean().optional(),
	audibleNotificationVolume: z.number().min(0).max(1).optional(),
	audibleNotificationEvents: z
		.object({
			permission: z.boolean(),
			review: z.boolean(),
			failure: z.boolean(),
		})
		.optional(),
	audibleNotificationsOnlyWhenHidden: z.boolean().optional(),
	audibleNotificationSuppressCurrentProject: z
		.object({
			permission: z.boolean(),
			review: z.boolean(),
			failure: z.boolean(),
		})
		.optional(),
	claudeLaunchPermissionMode: claudeLaunchPermissionModeSchema.optional(),
	codexApprovalsReviewer: codexApprovalsReviewerSchema.optional(),
	lowerAgentProcessPriority: z.boolean().optional(),
	terminalFontWeight: z.number().min(100).max(900).optional(),
	logLevel: z.enum(["debug", "info", "warn", "error"]).optional(),
	fileEditorAutosaveMode: z.enum(["off", "delay", "focus"]).optional(),
	codeNavigationEnabled: z.boolean().optional(),
	workEnabled: z.boolean().optional(),
	showGeneratedWorktrees: z.boolean().optional(),
	groupBranchesByFolder: z.boolean().optional(),
	lspServers: lspServersSchema.optional(),
	defaultBaseRef: z.string().optional(),
	defaultUseWorktree: z.boolean().optional(),
	worktreeSetupScript: z.string().optional(),
	backupIntervalMinutes: z.number().min(0).optional(),
});
export type RuntimeConfigSaveRequest = z.infer<typeof runtimeConfigSaveRequestSchema>;
