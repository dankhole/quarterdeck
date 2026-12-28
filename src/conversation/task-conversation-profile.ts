import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { RuntimeTaskSessionSummary } from "../core/index.js";
import type { NativeTaskSessionProcessIdentity, NativeTaskSessionProfileEnvironment } from "../terminal/index.js";
import { resolveDefaultConversationHistoryRoots } from "./provider-source-locator.js";

// Environment values are literal filesystem paths. An explicitly empty profile is unavailable,
// not permission to fall back to another account or resolve the empty string against the checkout.
function resolveProfileRoot(
	launchPath: string,
	override: string | undefined,
	home: string | undefined,
	folder: string,
) {
	if (override !== undefined) return override === "" ? "" : resolve(launchPath, override);
	const base = home ?? homedir();
	return base === "" ? "" : resolve(launchPath, join(base, folder));
}

export function resolveClaudeTaskProfileRoot(launchPath: string, profile: NativeTaskSessionProfileEnvironment): string {
	return resolveProfileRoot(launchPath, profile.CLAUDE_CONFIG_DIR, profile.HOME, ".claude");
}

/** The native process snapshot already includes inherited overrides. Never overlay today's runtime environment. */
export function resolveTaskConversationLaunch(
	summary: RuntimeTaskSessionSummary,
	active: NativeTaskSessionProcessIdentity | null | undefined,
) {
	const launchPath = summary.sessionLaunchPath;
	if (
		!active ||
		!summary.sessionInstanceId ||
		active.sessionInstanceId !== summary.sessionInstanceId ||
		summary.pid == null ||
		active.pid !== summary.pid ||
		active.agentId !== summary.agentId ||
		!launchPath ||
		!isAbsolute(launchPath)
	)
		return null;
	const launch = { sessionInstanceId: active.sessionInstanceId, sessionLaunchPath: launchPath };
	if (summary.agentId === "pi") return { ...launch, agentId: summary.agentId, trustedHistoryRoots: [] } as const;
	if (summary.agentId !== "claude" && summary.agentId !== "codex") return null;
	const profile = active.profileEnvironment;
	const claudeRoot = resolveClaudeTaskProfileRoot(launchPath, profile);
	const codexHome = resolveProfileRoot(launchPath, profile.CODEX_HOME, profile.HOME, ".codex");
	const profileRoot = summary.agentId === "claude" ? claudeRoot : codexHome;
	if (!profileRoot) return null;
	const roots = resolveDefaultConversationHistoryRoots({
		environment: { CLAUDE_CONFIG_DIR: claudeRoot, CODEX_HOME: codexHome },
	});
	return {
		...launch,
		agentId: summary.agentId,
		profileRoot,
		roots,
		trustedHistoryRoots: roots[summary.agentId],
	};
}
