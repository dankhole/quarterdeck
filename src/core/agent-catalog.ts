import type { RuntimeAgentId } from "./api-contract";

/** Exact releases validated against Pi’s native extension and session contracts, preferred install first. */
export const SUPPORTED_PI_VERSIONS = ["1.12.0", "1.11.0", "1.10.0", "1.9.0", "1.8.0", "1.7.0", "1.6.0"] as const;
export const RECOMMENDED_PI_VERSION = SUPPORTED_PI_VERSIONS[0];

export function isSupportedPiVersion(version: string): boolean {
	return SUPPORTED_PI_VERSIONS.some((supported) => supported === version);
}

export interface RuntimeAgentCatalogEntry {
	id: RuntimeAgentId;
	label: string;
	binary: string;
	baseArgs: string[];
	description: string;
	installCommand: string;
	windowsInstallCommand?: string;
	installUrl: string;
	signInCommand: string;
	signInDescription: string;
	apiKeySignInCommand?: string;
	windowsApiKeySignInCommand?: string;
	authStatusCommand?: string;
}

export const RUNTIME_AGENT_CATALOG: RuntimeAgentCatalogEntry[] = [
	{
		id: "claude",
		label: "Claude Code",
		binary: "claude",
		baseArgs: [],
		description: "Anthropic's coding agent CLI with access to Claude models.",
		installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
		windowsInstallCommand: "irm https://claude.ai/install.ps1 | iex",
		installUrl: "https://code.claude.com/docs/en/getting-started",
		signInCommand: "claude",
		signInDescription: "Follow the browser prompt, or configure supported cloud-provider credentials.",
		authStatusCommand: "claude auth status",
	},
	{
		id: "codex",
		label: "OpenAI Codex",
		binary: "codex",
		baseArgs: [],
		description: "OpenAI's coding agent CLI with ChatGPT or API-key authentication.",
		installCommand: "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
		windowsInstallCommand: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"',
		installUrl: "https://developers.openai.com/codex/cli",
		signInCommand: "codex login",
		signInDescription: "Use ChatGPT browser sign-in, or set OPENAI_API_KEY and run the API-key command.",
		apiKeySignInCommand: "printenv OPENAI_API_KEY | codex login --with-api-key",
		windowsApiKeySignInCommand: "$env:OPENAI_API_KEY | codex login --with-api-key",
		authStatusCommand: "codex login status",
	},
	{
		id: "pi",
		label: "Pi",
		binary: "pi",
		baseArgs: [],
		description: "Pi with native execution and launch-scoped lifecycle tracking.",
		installCommand: `npm install -g --ignore-scripts @earendil-works/pi-coding-agent@${RECOMMENDED_PI_VERSION}`,
		installUrl: `https://www.npmjs.com/package/@earendil-works/pi-coding-agent/v/${RECOMMENDED_PI_VERSION}`,
		signInCommand: "pi",
		signInDescription: "Start Pi, enter /login, and choose a provider.",
	},
];

export const RUNTIME_LAUNCH_SUPPORTED_AGENT_IDS: readonly RuntimeAgentId[] = ["claude", "codex", "pi"];

const RUNTIME_LAUNCH_SUPPORTED_AGENT_ID_SET = new Set<RuntimeAgentId>(RUNTIME_LAUNCH_SUPPORTED_AGENT_IDS);

export function isRuntimeAgentLaunchSupported(agentId: string): agentId is RuntimeAgentId {
	return RUNTIME_LAUNCH_SUPPORTED_AGENT_ID_SET.has(agentId as RuntimeAgentId);
}

export function getRuntimeLaunchSupportedAgentCatalog(): RuntimeAgentCatalogEntry[] {
	return RUNTIME_AGENT_CATALOG.filter((entry) => isRuntimeAgentLaunchSupported(entry.id));
}

export function getRuntimeAgentCatalogEntry(agentId: RuntimeAgentId): RuntimeAgentCatalogEntry | null {
	return RUNTIME_AGENT_CATALOG.find((entry) => entry.id === agentId) ?? null;
}
