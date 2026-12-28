import { join } from "node:path";

import { buildClaudeHooksSettings, buildClaudeHttpHooksSettings } from "../claude-hooks";
import { buildCodexHookConfigOverrides, CODEX_HOOKS_FEATURE_NAME, serializeCodexTomlValue } from "../codex-hooks";
import type {
	ClaudeLaunchPermissionMode,
	CodexApprovalsReviewer,
	ManagedClaudePermissionMode,
	RuntimeAgentId,
	RuntimeCodexOptions,
	RuntimePersistedClaudeOptions,
	RuntimePiOptions,
	RuntimeTaskImage,
	RuntimeTaskSessionSummary,
} from "../core";
import {
	buildQuarterdeckHookCommandParts,
	createTaggedLogger,
	mergeProcessEnvironment,
	toRuntimeClaudeOptions,
} from "../core";
import { lockedFileSystem } from "../fs";
import { prepareHookTransitionOutboxDirectoryCapability } from "../hook-transition-outbox-private-directory";
import { getRuntimeHomePath } from "../state";
import { createClaudeRendererEnvironment } from "./claude-renderer-policy";
import { createClaudeOutputTransitionHooks } from "./claude-turn-interruption";
import { createCodexApprovalPromptDetector } from "./codex-approval-prompt";
import { createCodexTurnInterruptionDetector } from "./codex-turn-interruption";
import { getActiveHookHttpChannel } from "./hook-http-channel";
import { createHookRuntimeEnv, QUARTERDECK_HOOK_PRIVATE_OUTBOX_ENV } from "./hook-runtime-context";
import {
	buildPiLifecycleExtensionSource,
	QUARTERDECK_PI_HOOK_COMMAND_ENV,
	QUARTERDECK_PI_HOOK_HTTP_URL_ENV,
	QUARTERDECK_PI_WORKTREE_TRUST_SCOPE_ENV,
} from "./pi-lifecycle-extension";
import { PI_LIVE_SETTINGS_ENV } from "./pi-live-settings";
import { preparePiPromptDelivery } from "./pi-prompt-delivery";
import { resolvePiWorktreeTrustScope } from "./pi-worktree-trust";
import {
	canApplyCodexRenderedTurnInterruption,
	type OutputInspectionSummary,
	type SessionTransitionEvent,
} from "./session-state-machine";
import { prepareTaskPromptWithImages } from "./task-image-prompt";
import type { TerminalScreenSnapshot } from "./terminal-state-mirror";
import { buildWorktreeContextPrompt } from "./worktree-context";

export interface AgentAdapterLaunchInput {
	taskId: string;
	agentId: RuntimeAgentId;
	binary?: string;
	args: string[];
	cwd: string;
	prompt: string;
	images?: RuntimeTaskImage[];
	resumeConversation?: boolean;
	resumeSessionId?: string;
	env?: Record<string, string | undefined>;
	projectId?: string;
	projectPath?: string;
	hookSessionInstanceId?: string;
	claudeLaunchPermissionMode?: ClaudeLaunchPermissionMode;
	codexApprovalsReviewer?: CodexApprovalsReviewer;
	codexOptions?: RuntimeCodexOptions;
	piOptions?: RuntimePiOptions;
	claudeOptions?: RuntimePersistedClaudeOptions;
	worktreeSystemPromptTemplate?: string;
}

export type AgentOutputTransitionDetector = (
	screen: TerminalScreenSnapshot,
	summary: OutputInspectionSummary,
) => SessionTransitionEvent | null;

export type AgentOutputTransitionInspectionPredicate = (summary: OutputInspectionSummary) => boolean;

export interface PreparedAgentLaunch {
	binary?: string;
	args: string[];
	env: Record<string, string | undefined>;
	cleanup?: () => Promise<void>;
	detectOutputTransition?: AgentOutputTransitionDetector;
	shouldInspectOutputForTransition?: AgentOutputTransitionInspectionPredicate;
	resetOutputTransitionDetection?: () => void;
	/** Observes a bare Escape written to the provider before the PTY write. */
	observeBareEscapeInput?: (summary: RuntimeTaskSessionSummary, occurredAt: number) => void;
}

interface HookContext {
	taskId: string;
	projectId: string;
	sessionInstanceId?: string;
}

interface AgentSessionAdapter {
	prepare(input: AgentAdapterLaunchInput): Promise<PreparedAgentLaunch>;
}

function resolveHookContext(input: AgentAdapterLaunchInput): HookContext | null {
	const projectId = input.projectId?.trim();
	if (!projectId) {
		return null;
	}
	return {
		taskId: input.taskId,
		projectId,
		sessionInstanceId: input.hookSessionInstanceId,
	};
}

function hasCliOption(args: string[], optionName: string): boolean {
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (!arg) continue;
		if (arg === optionName || arg.startsWith(`${optionName}=`)) {
			return true;
		}
	}
	return false;
}

function hasCodexConfigOverride(args: string[], configKey: string): boolean {
	const prefix = `${configKey}=`;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		const nextArg = args[i + 1];
		if (!arg) continue;
		if ((arg === "-c" || arg === "--config") && nextArg?.startsWith(prefix)) {
			return true;
		}
		if (arg.startsWith("-c=") && arg.slice("-c=".length).startsWith(prefix)) {
			return true;
		}
		if (arg.startsWith("--config=") && arg.slice("--config=".length).startsWith(prefix)) {
			return true;
		}
	}
	return false;
}

function removeCliOption(args: string[], optionName: string): void {
	for (let index = args.length - 1; index >= 0; index -= 1) {
		const arg = args[index];
		if (arg === optionName || arg?.startsWith(`${optionName}=`)) {
			args.splice(index, 1);
		}
	}
}

function removeCliOptionWithValue(args: string[], optionName: string): void {
	for (let index = args.length - 1; index >= 0; index -= 1) {
		const arg = args[index];
		if (arg?.startsWith(`${optionName}=`)) {
			args.splice(index, 1);
			continue;
		}
		if (arg === optionName) {
			const nextArg = args[index + 1];
			const valueCount = nextArg && nextArg !== "--" && !nextArg.startsWith("-") ? 1 : 0;
			args.splice(index, 1 + valueCount);
		}
	}
}

function applyManagedClaudePermissionMode(args: string[], mode: ManagedClaudePermissionMode): void {
	const originalOptionTerminatorIndex = args.indexOf("--");
	const optionArgCount = originalOptionTerminatorIndex === -1 ? args.length : originalOptionTerminatorIndex;
	const optionArgs = args.slice(0, optionArgCount);
	removeCliOptionWithValue(optionArgs, "--permission-mode");
	removeCliOption(optionArgs, "--dangerously-skip-permissions");
	removeCliOption(optionArgs, "--allow-dangerously-skip-permissions");
	args.splice(0, optionArgCount, ...optionArgs);
	const optionTerminatorIndex = args.indexOf("--");
	const cliMode = mode === "default" ? "manual" : mode;
	args.splice(optionTerminatorIndex === -1 ? args.length : optionTerminatorIndex, 0, "--permission-mode", cliMode);
}

function removeCodexConfigOverrides(args: string[], configKey: string): void {
	const prefix = `${configKey}=`;
	for (let index = args.length - 1; index >= 0; index -= 1) {
		const arg = args[index];
		if ((arg === "-c" || arg === "--config") && args[index + 1]?.startsWith(prefix)) {
			args.splice(index, 2);
			continue;
		}
		if (
			(arg?.startsWith("-c=") && arg.slice("-c=".length).startsWith(prefix)) ||
			(arg?.startsWith("--config=") && arg.slice("--config=".length).startsWith(prefix))
		) {
			args.splice(index, 1);
		}
	}
}

// Per-state-home files: runtime admission allows one owner, and only that owner writes them.
const CLAUDE_COMMAND_HOOK_SETTINGS_FILE = "settings.json";
const CLAUDE_HTTP_HOOK_SETTINGS_FILE = "settings-http.json";

function getHookAgentDirectory(agentId: RuntimeAgentId): string {
	return join(getRuntimeHomePath(), "hooks", agentId);
}

function getPiLifecycleExtensionPath(): string {
	return join(getHookAgentDirectory("pi"), "quarterdeck-lifecycle.js");
}

async function ensureTextFile(filePath: string, content: string, executable = false): Promise<void> {
	await lockedFileSystem.writeTextFileAtomic(filePath, content, {
		executable,
	});
}

function hasCodexFeatureEnabled(args: string[], featureName: string): boolean {
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		const nextArg = args[i + 1];
		if (!arg) {
			continue;
		}
		if (arg === "--enable" && nextArg === featureName) {
			return true;
		}
		if (arg.startsWith("--enable=") && arg.slice("--enable=".length) === featureName) {
			return true;
		}
		if ((arg === "-c" || arg === "--config") && nextArg === `features.${featureName}=true`) {
			return true;
		}
		if (arg.startsWith("-c=") && arg.slice("-c=".length) === `features.${featureName}=true`) {
			return true;
		}
		if (arg.startsWith("--config=") && arg.slice("--config=".length) === `features.${featureName}=true`) {
			return true;
		}
	}
	return false;
}

function findCodexGlobalArgInsertIndex(args: string[]): number {
	const subcommandIndex = args.findIndex((arg) => arg === "resume" || arg === "fork");
	return subcommandIndex === -1 ? args.length : subcommandIndex;
}

function insertCodexGlobalArgs(args: string[], values: string[]): void {
	args.splice(findCodexGlobalArgInsertIndex(args), 0, ...values);
}

function withPrompt(args: string[], prompt: string, mode: "append" | "flag", flag?: string): PreparedAgentLaunch {
	const trimmed = prompt.trim();
	if (!trimmed) {
		return {
			args,
			env: {},
		};
	}
	if (mode === "flag" && flag) {
		args.push(flag, trimmed);
	} else {
		args.push(trimmed);
	}
	return {
		args,
		env: {},
	};
}

/**
 * Applies per-task Claude choices over configured `--model` / `--effort` args, as Codex does. Unlike
 * Codex, they also apply on resume: a Claude conversation does not retain its launch model, so
 * `--resume` without them would fall back to the configured default.
 */
function applyClaudeTaskOptions(args: string[], persisted: RuntimePersistedClaudeOptions | undefined): void {
	// Persisted effort is an open token; an unknown level (for example from a newer runtime) is dropped
	// so the configured effort applies instead of the CLI rejecting the launch.
	const options = toRuntimeClaudeOptions(persisted);
	const effort = options?.effort;
	const values: string[] = [];
	if (options?.model) values.push("--model", options.model);
	if (effort) values.push("--effort", effort);
	if (values.length === 0) {
		return;
	}
	const originalOptionTerminatorIndex = args.indexOf("--");
	const optionArgCount = originalOptionTerminatorIndex === -1 ? args.length : originalOptionTerminatorIndex;
	const optionArgs = args.slice(0, optionArgCount);
	if (options?.model) removeCliOptionWithValue(optionArgs, "--model");
	if (effort) removeCliOptionWithValue(optionArgs, "--effort");
	args.splice(0, optionArgCount, ...optionArgs, ...values);
}

const log = createTaggedLogger("agent-launch");

const claudeAdapter: AgentSessionAdapter = {
	async prepare(input) {
		const args = [...input.args];
		if (input.claudeLaunchPermissionMode && input.claudeLaunchPermissionMode !== "inherit") {
			applyManagedClaudePermissionMode(args, input.claudeLaunchPermissionMode);
		}
		applyClaudeTaskOptions(args, input.claudeOptions);
		const env: Record<string, string | undefined> = {
			[QUARTERDECK_HOOK_PRIVATE_OUTBOX_ENV]: "",
			FORCE_HYPERLINK: "1",
			...createClaudeRendererEnvironment({ args, envOverrides: input.env }),
		};
		if (input.resumeConversation && !hasCliOption(args, "--continue") && !hasCliOption(args, "--resume")) {
			const resumeTarget = input.resumeSessionId?.trim();
			if (resumeTarget) {
				args.push("--resume", resumeTarget);
				log.debug("claude resume using stored session id", {
					taskId: input.taskId,
					hasStoredResumeSessionId: true,
				});
			} else {
				args.push("--continue");
				log.warn("claude resume falling back to --continue (no stored resumeSessionId)", {
					taskId: input.taskId,
				});
			}
		} else if (input.resumeConversation) {
			log.debug("claude resume option already configured", {
				taskId: input.taskId,
				hasStoredResumeSessionId: Boolean(input.resumeSessionId?.trim()),
			});
		}

		const hooks = resolveHookContext(input);
		if (hooks) {
			// Best-effort hooks POST to this runtime's published loopback endpoint;
			// without one, they keep `hooks notify` commands. Claude watches settings
			// files, so each variant has its own file: rewriting a shared file would
			// switch the transport of sessions launched with the other variant. The
			// inherited env (process plus request overrides) seeds the proxy bypass.
			const httpNotify =
				getActiveHookHttpChannel()?.prepareLaunch(hooks, mergeProcessEnvironment(process.env, input.env ?? {})) ??
				null;
			const settingsPath = join(
				getHookAgentDirectory("claude"),
				httpNotify ? CLAUDE_HTTP_HOOK_SETTINGS_FILE : CLAUDE_COMMAND_HOOK_SETTINGS_FILE,
			);
			const hooksSettings = httpNotify
				? buildClaudeHttpHooksSettings({ httpNotify: httpNotify.transport })
				: buildClaudeHooksSettings();
			await ensureTextFile(settingsPath, JSON.stringify(hooksSettings, null, 2));
			args.push("--settings", settingsPath);
			Object.assign(
				env,
				createHookRuntimeEnv(hooks, await prepareHookTransitionOutboxDirectoryCapability()),
				httpNotify?.env,
			);
		}

		// Inject worktree context so the agent knows it's in an isolated worktree,
		// not the main repo. Must go before "--" which terminates option parsing.
		if (!hasCliOption(args, "--append-system-prompt") && !hasCliOption(args, "--system-prompt")) {
			const worktreeContext = await buildWorktreeContextPrompt({
				cwd: input.cwd,
				projectPath: input.projectPath,
				template: input.worktreeSystemPromptTemplate,
			});
			if (worktreeContext) {
				args.push("--append-system-prompt", worktreeContext);
			}
		}

		// "--" terminates option parsing so the prompt positional arg can't be
		// consumed by variadic flags.
		if (input.prompt.trim()) {
			args.push("--");
		}
		const withPromptLaunch = withPrompt(args, input.prompt, "append");
		log.debug("claude adapter prepared launch", {
			taskId: input.taskId,
			claudeLaunchPermissionMode: input.claudeLaunchPermissionMode ?? "inherit",
			argCount: withPromptLaunch.args.length,
			promptLength: input.prompt.trim().length,
			resumeConversation: input.resumeConversation ?? false,
		});
		return {
			...withPromptLaunch,
			env: {
				...withPromptLaunch.env,
				...env,
			},
			...createClaudeOutputTransitionHooks(input.hookSessionInstanceId),
		};
	},
};

export async function prepareCodexLaunchConfiguration(
	input: AgentAdapterLaunchInput,
): Promise<{ args: string[]; env: Record<string, string | undefined> }> {
	const codexArgs = [...input.args];
	const env: Record<string, string | undefined> = { [QUARTERDECK_HOOK_PRIVATE_OUTBOX_ENV]: "" };

	// Starting choices must not overwrite model changes made inside an existing session.
	if (!input.resumeConversation && !codexArgs.includes("resume") && !codexArgs.includes("fork")) {
		if (input.codexOptions?.model) {
			removeCliOptionWithValue(codexArgs, "--model");
			removeCliOptionWithValue(codexArgs, "-m");
			removeCodexConfigOverrides(codexArgs, "model");
			insertCodexGlobalArgs(codexArgs, ["--model", input.codexOptions.model]);
		}
		if (input.codexOptions?.reasoningEffort) {
			removeCodexConfigOverrides(codexArgs, "model_reasoning_effort");
			insertCodexGlobalArgs(codexArgs, [
				"-c",
				`model_reasoning_effort=${serializeCodexTomlValue(input.codexOptions.reasoningEffort)}`,
			]);
		}
	}

	if (input.codexApprovalsReviewer === "dangerously_bypass") {
		removeCliOption(codexArgs, "--approve-for-me");
		removeCliOption(codexArgs, "--not-so-yolo");
		removeCodexConfigOverrides(codexArgs, "approvals_reviewer");
		if (
			!hasCliOption(codexArgs, "--dangerously-bypass-approvals-and-sandbox") &&
			!hasCliOption(codexArgs, "--yolo")
		) {
			insertCodexGlobalArgs(codexArgs, ["--dangerously-bypass-approvals-and-sandbox"]);
		}
	} else if (input.codexApprovalsReviewer === "auto_review") {
		removeCliOption(codexArgs, "--dangerously-bypass-approvals-and-sandbox");
		removeCliOption(codexArgs, "--yolo");
		removeCodexConfigOverrides(codexArgs, "approvals_reviewer");
		if (!hasCliOption(codexArgs, "--approve-for-me") && !hasCliOption(codexArgs, "--not-so-yolo")) {
			insertCodexGlobalArgs(codexArgs, ["--approve-for-me"]);
		}
	} else if (input.codexApprovalsReviewer === "user") {
		removeCliOption(codexArgs, "--approve-for-me");
		removeCliOption(codexArgs, "--not-so-yolo");
		removeCliOption(codexArgs, "--dangerously-bypass-approvals-and-sandbox");
		removeCliOption(codexArgs, "--yolo");
		removeCodexConfigOverrides(codexArgs, "approvals_reviewer");
		insertCodexGlobalArgs(codexArgs, ["-c", 'approvals_reviewer="user"']);
	}

	if (input.resumeConversation) {
		if (!codexArgs.includes("resume")) codexArgs.push("resume");
		const resumeIndex = codexArgs.indexOf("resume");
		const hasResumeTarget = codexArgs.slice(resumeIndex + 1).some((arg) => arg !== "--last" && !arg.startsWith("-"));
		if (!hasResumeTarget && !hasCliOption(codexArgs, "--last")) {
			const resumeTarget = input.resumeSessionId?.trim();
			if (resumeTarget) {
				log.debug("codex resume using stored session id", { taskId: input.taskId, hasStoredResumeSessionId: true });
				codexArgs.push(resumeTarget);
			} else {
				log.warn("codex resume falling back to --last (no stored resumeSessionId)", { taskId: input.taskId });
				codexArgs.push("--last");
			}
		}
	}

	const hooks = resolveHookContext(input);
	if (hooks) {
		Object.assign(env, createHookRuntimeEnv(hooks, await prepareHookTransitionOutboxDirectoryCapability()));
	}
	if (!hasCodexFeatureEnabled(codexArgs, CODEX_HOOKS_FEATURE_NAME)) {
		insertCodexGlobalArgs(codexArgs, ["--enable", CODEX_HOOKS_FEATURE_NAME]);
	}
	if (hooks) {
		const hookOverrides = buildCodexHookConfigOverrides();
		insertCodexGlobalArgs(codexArgs, hookOverrides);
		log.debug("Codex hook launch config prepared", {
			taskId: hooks.taskId,
			projectId: hooks.projectId,
			featureName: CODEX_HOOKS_FEATURE_NAME,
			hookOverrideCount: hookOverrides.length / 2,
			resumeConversation: input.resumeConversation ?? false,
			hasResumeSessionId: !!input.resumeSessionId?.trim(),
		});
	} else {
		log.debug("Codex launch has no Quarterdeck hook context", {
			taskId: input.taskId,
			featureName: CODEX_HOOKS_FEATURE_NAME,
		});
	}
	if (!hasCodexConfigOverride(codexArgs, "check_for_update_on_startup")) {
		insertCodexGlobalArgs(codexArgs, ["-c", "check_for_update_on_startup=false"]);
	}
	if (!hasCodexConfigOverride(codexArgs, "developer_instructions")) {
		const worktreeContext = await buildWorktreeContextPrompt({
			cwd: input.cwd,
			projectPath: input.projectPath,
			template: input.worktreeSystemPromptTemplate,
		});
		if (worktreeContext) {
			insertCodexGlobalArgs(codexArgs, ["-c", `developer_instructions=${serializeCodexTomlValue(worktreeContext)}`]);
		}
	}
	return { args: codexArgs, env };
}

const codexAdapter: AgentSessionAdapter = {
	async prepare(input) {
		const { args: codexArgs, env } = await prepareCodexLaunchConfiguration(input);
		// Keep the managed PTY responsible for the session rather than a shared daemon.
		removeCliOption(codexArgs, "--no-daemon");
		insertCodexGlobalArgs(codexArgs, ["--no-daemon"]);
		// Renderer policy belongs to native TUI launches, not shared app-server configuration.
		removeCliOption(codexArgs, "--no-alt-screen");
		for (const [key, value] of [
			["tui.fullscreen_transcript", "true"],
			["tui.alternate_screen", '"always"'],
			["tui.raw_output_mode", "false"],
		] as const) {
			removeCodexConfigOverrides(codexArgs, key);
			insertCodexGlobalArgs(codexArgs, ["-c", `${key}=${value}`]);
		}
		const binary = input.binary;
		const approvalPromptDetector = createCodexApprovalPromptDetector();
		const turnInterruptionDetector = createCodexTurnInterruptionDetector();

		const trimmed = input.prompt.trim();
		if (trimmed) {
			// Terminate Codex option parsing before the prompt positional. This is
			// harmless for regular prompts and required for prompts that start with "-".
			codexArgs.push("--", trimmed);
		}

		log.debug("codex adapter prepared launch", {
			taskId: input.taskId,
			resumeConversation: input.resumeConversation ?? false,
			hasResumeSessionId: Boolean(input.resumeSessionId?.trim()),
			hasResumeArg: codexArgs.includes("resume"),
			hasLastFlag: hasCliOption(codexArgs, "--last"),
			codexArgCount: codexArgs.length,
		});
		return {
			binary,
			args: codexArgs,
			env,
			detectOutputTransition: (screen, summary) =>
				turnInterruptionDetector.detect(screen, summary) ?? approvalPromptDetector.detect(screen, summary),
			shouldInspectOutputForTransition: (summary) =>
				canApplyCodexRenderedTurnInterruption(summary) ||
				(summary.state === "awaiting_review" && summary.reviewReason === "unconfirmed"),
			resetOutputTransitionDetection: approvalPromptDetector.reset,
		};
	},
};

// Pi consumes the next token for these native options even if it starts with
// "--". Do not mistake a literal value (notably a system prompt) for a TUI option.
const PI_VALUE_OPTIONS = new Set([
	"--provider",
	"--model",
	"--api-key",
	"--system-prompt",
	"--append-system-prompt",
	"--name",
	"-n",
	"--session",
	"--session-id",
	"--fork",
	"--session-dir",
	"--models",
	"--tools",
	"-t",
	"--exclude-tools",
	"-xt",
	"--thinking",
	"--export",
	"--extension",
	"-e",
	"--skill",
	"--prompt-template",
	"--theme",
]);

function findPiOptionTerminatorIndex(args: string[]): number {
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === "--") return index;
		if (arg && PI_VALUE_OPTIONS.has(arg)) index += 1;
	}
	return -1;
}

function applyManagedPiTuiMode(args: string[]): void {
	let hasTuiMode = false;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg && PI_VALUE_OPTIONS.has(arg)) {
			index += 1;
			continue;
		}
		if (arg === "--tui-mode" && (args[index + 1] === "regular" || args[index + 1] === "fullscreen")) {
			// Keep the option boundary: removing it could make a preceding extension
			// flag consume a positional message as its optional value.
			args[index + 1] = "fullscreen";
			hasTuiMode = true;
			index += 1;
		}
	}
	// Only the separate value syntax is native Pi syntax. Leave unsupported
	// forms and invalid values to Pi rather than swallowing unrelated positionals.
	if (!hasTuiMode) args.push("--tui-mode", "fullscreen");
}

const piAdapter: AgentSessionAdapter = {
	async prepare(input) {
		const args = [...input.args];
		const separatorIndex = findPiOptionTerminatorIndex(args);
		const positionalArgs = separatorIndex < 0 ? [] : args.splice(separatorIndex + 1);
		if (separatorIndex >= 0) args.pop();
		// Starting choices must not override model/thinking changes recorded in a resumed Pi session.
		if (!input.resumeConversation && input.piOptions?.model) {
			removeCliOptionWithValue(args, "--provider");
			removeCliOptionWithValue(args, "--model");
			removeCliOptionWithValue(args, "--models");
			args.push("--provider", input.piOptions.model.provider, "--model", input.piOptions.model.id);
		}
		if (!input.resumeConversation && input.piOptions?.thinkingLevel !== undefined) {
			removeCliOptionWithValue(args, "--thinking");
			args.push("--thinking", input.piOptions.thinkingLevel);
		}
		if (input.resumeConversation) {
			const resumeSessionId = input.resumeSessionId?.trim();
			if (resumeSessionId) {
				// Exact recovery restores the session's own model and thinking, even with custom CLI defaults.
				for (const option of ["--provider", "--model", "--models", "--thinking"]) {
					removeCliOptionWithValue(args, option);
				}
				// Exact recovery identity takes precedence over saved custom CLI arguments.
				removeCliOptionWithValue(args, "--session");
				removeCliOption(args, "--continue");
				removeCliOption(args, "-c");
				removeCliOption(args, "--resume");
				removeCliOption(args, "-r");
				removeCliOption(args, "--no-session");
				removeCliOptionWithValue(args, "--session-id");
				removeCliOptionWithValue(args, "--fork");
				args.push("--session", resumeSessionId);
			} else if (
				!resumeSessionId &&
				!hasCliOption(args, "--continue") &&
				!hasCliOption(args, "--session") &&
				!hasCliOption(args, "--resume")
			) {
				args.push("--continue");
			}
		}
		const env: Record<string, string | undefined> = {
			[QUARTERDECK_HOOK_PRIVATE_OUTBOX_ENV]: "",
			// Advertise the managed terminal's OSC 8 capability, overriding inherited
			// env preferences without spoofing TERM_PROGRAM. Pi's explicit native
			// terminal.hyperlinks setting still takes precedence over this env hint.
			PI_HYPERLINKS: "1",
			// Always override process/request inheritance, including unmanaged launches.
			[QUARTERDECK_PI_WORKTREE_TRUST_SCOPE_ENV]: undefined,
			[PI_LIVE_SETTINGS_ENV]: undefined,
		};
		const hooks = resolveHookContext(input);
		if (hooks) {
			if (hooks.taskId.trim() && hooks.sessionInstanceId?.trim()) {
				env[QUARTERDECK_PI_WORKTREE_TRUST_SCOPE_ENV] = await resolvePiWorktreeTrustScope(input);
			}
			const extensionPath = getPiLifecycleExtensionPath();
			await ensureTextFile(extensionPath, buildPiLifecycleExtensionSource());
			if (!args.includes(extensionPath)) {
				args.push("--extension", extensionPath);
			}
			Object.assign(env, createHookRuntimeEnv(hooks, await prepareHookTransitionOutboxDirectoryCapability()), {
				[QUARTERDECK_PI_HOOK_COMMAND_ENV]: JSON.stringify(buildQuarterdeckHookCommandParts(["hooks", "notify"])),
			});
			// Best-effort activity hooks POST to this runtime's published loopback
			// endpoint in-process instead of spawning `hooks notify`, mirroring
			// Claude's `type: "http"` hooks; without a published channel, the
			// extension keeps spawning the command above. The inherited env
			// (process plus request overrides) seeds the proxy bypass.
			const httpNotify =
				getActiveHookHttpChannel()?.prepareLaunch(hooks, mergeProcessEnvironment(process.env, input.env ?? {})) ??
				null;
			if (httpNotify) {
				Object.assign(env, httpNotify.env, { [QUARTERDECK_PI_HOOK_HTTP_URL_ENV]: httpNotify.transport.url });
			}
		}

		applyManagedPiTuiMode(args);
		// Prepare content last: earlier asynchronous hook/trust failures must not
		// strand a private prompt file. The process owner retains its cleanup.
		// Pi expands every @ prefix after --, including bare @. Keep native
		// file/image references out of the task text and preserve their order.
		const positionalFileArgs = positionalArgs.filter((arg) => arg.startsWith("@"));
		const positionalMessages = positionalArgs.filter((arg) => !arg.startsWith("@"));
		const delivery = await preparePiPromptDelivery(input.prompt, { additionalFileText: positionalMessages });
		if (delivery.cleanup) {
			// Native @file text always joins the first positional message. Put its
			// instruction first so custom messages cannot turn it into a later turn.
			// Explicit -- messages stay in that first turn inside the task file;
			// native @file references remain argv so Pi can attach their contents.
			args.unshift(...delivery.args);
			if (separatorIndex >= 0) args.push("--", ...positionalFileArgs);
		} else {
			if (separatorIndex >= 0 || delivery.args.length > 0) args.push("--", ...positionalArgs);
			args.push(...delivery.args);
		}
		const channel = getActiveHookHttpChannel();
		const live = hooks && channel?.getNotifyUrl() ? await channel.piLiveSettings.prepare(hooks) : undefined;
		if (live) env[PI_LIVE_SETTINGS_ENV] = live.env;
		log.debug("pi adapter prepared launch", {
			taskId: input.taskId,
			argCount: args.length,
			promptLength: input.prompt.trim().length,
			hookBridge: Boolean(hooks),
		});
		return {
			binary: input.binary,
			args,
			env,
			cleanup: live
				? async () => {
						live.close();
						await delivery.cleanup?.();
					}
				: delivery.cleanup,
		};
	},
};

const ADAPTERS: Record<RuntimeAgentId, AgentSessionAdapter> = {
	claude: claudeAdapter,
	codex: codexAdapter,
	pi: piAdapter,
};

export async function prepareAgentLaunch(input: AgentAdapterLaunchInput): Promise<PreparedAgentLaunch> {
	log.debug("prepareAgentLaunch called", {
		taskId: input.taskId,
		agentId: input.agentId,
		hasProjectPath: Boolean(input.projectPath),
		hasPrompt: input.prompt.trim().length > 0,
		imageCount: input.images?.length ?? 0,
		resumeConversation: input.resumeConversation ?? false,
		hasResumeSessionId: Boolean(input.resumeSessionId?.trim()),
	});
	const preparedPrompt = await prepareTaskPromptWithImages({
		prompt: input.prompt,
		images: input.images,
	});
	return await ADAPTERS[input.agentId].prepare({
		...input,
		prompt: preparedPrompt,
	});
}
