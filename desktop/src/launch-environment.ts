import { userInfo } from "node:os";
import {
	type DesktopExecutableDiscoveryDependencies,
	discoverDesktopExecutableDirectories,
} from "./executable-path-discovery.js";
import { withDesktopPath } from "./helper-path.js";
import type { DesktopInstallationAdmission } from "./installation-preflight.js";
import {
	captureLoginEnvironment,
	type LoginShellCaptureOptions,
	type ShellCaptureFailureReason,
} from "./shell-capture.js";

const LOGIN_SHELLS = new Set([
	"/bin/zsh",
	"/bin/bash",
	"/bin/sh",
	"/usr/local/bin/zsh",
	"/usr/local/bin/bash",
	"/usr/local/bin/fish",
	"/opt/homebrew/bin/zsh",
	"/opt/homebrew/bin/bash",
	"/opt/homebrew/bin/fish",
]);
const SAFE_PATH = ["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const HELPER_INJECTION_VARIABLES = new Set([
	"QUARTERDECK_COMPANION_ASSETS_DIR",
	"NODE_OPTIONS",
	"NODE_PATH",
	"NODE_REPL_EXTERNAL_MODULE",
	"NODE_INSPECT_RESUME_ON_START",
	"NODE_CHANNEL_FD",
	"NODE_CHANNEL_SERIALIZATION_MODE",
	"ELECTRON_RUN_AS_NODE",
	"VSCODE_INSPECTOR_OPTIONS",
	"VSCODE_DEBUG_SETTINGS",
	"DYLD_INSERT_LIBRARIES",
	"DYLD_LIBRARY_PATH",
	"DYLD_FRAMEWORK_PATH",
	"LD_PRELOAD",
	"LD_LIBRARY_PATH",
	"QUARTERDECK_INSTALLATION_ID",
	"QUARTERDECK_INSTALLATION_SELECTOR_SHA256",
	"QUARTERDECK_INSTALLATION_LOCK_FD",
	"QUARTERDECK_INSTALLATION_LOCK_PATH",
]);
export type DesktopEnvironmentMode = "auto" | "inherit" | "login-shell";
export type DesktopEnvironmentFailureReason = "unsupported_shell" | ShellCaptureFailureReason;

export type DesktopLaunchEnvironmentResult =
	| { source: "inherited" | "login-shell"; environment: NodeJS.ProcessEnv }
	| {
			source: "fallback";
			environment: NodeJS.ProcessEnv;
			failureReason: DesktopEnvironmentFailureReason;
			shellExitedBeforeTimeout?: boolean;
			processCleanup: "not_needed" | "stopped" | "unconfirmed";
	  };

export interface DesktopLaunchEnvironmentOptions extends LoginShellCaptureOptions {
	inheritedEnvironment: Readonly<NodeJS.ProcessEnv>;
	mode?: DesktopEnvironmentMode;
	isolatedLab?: boolean;
	platform?: NodeJS.Platform;
	executableDiscovery?: DesktopExecutableDiscoveryDependencies;
	/** Main-process dependency only; no renderer can provide commands or arguments. */
	getLoginShell?: () => string | null;
}

/** Both bundled commands duplicate the admitted descriptor into child stdio slot 4. */
export function desktopHelperAdmissionEnvironment(
	admission: DesktopInstallationAdmission | undefined,
): NodeJS.ProcessEnv {
	if (!admission) return {};
	return {
		QUARTERDECK_INSTALLATION_LOCK_FD: "4",
		QUARTERDECK_INSTALLATION_LOCK_PATH: admission.path,
		...(admission.installId
			? {
					QUARTERDECK_INSTALLATION_ID: admission.installId,
					QUARTERDECK_INSTALLATION_SELECTOR_SHA256: admission.selectorSha256,
				}
			: {}),
	};
}

/** Preserve provider configuration while preventing inherited Node/Electron injection. */
export function sanitizeDesktopHelperEnvironment(
	environment: Readonly<NodeJS.ProcessEnv>,
	nodePath: string,
	discoveredDirectories: readonly string[] = [],
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	const entries: Array<[string, string]> = [];
	for (const [name, value] of Object.entries(environment)) {
		if (
			value === undefined ||
			!ENVIRONMENT_NAME.test(name) ||
			value.includes("\0") ||
			// An npm-launched CLI can carry explicit paths to a retired runtime past PATH filtering.
			(platform === "win32" && /^(?:NODE|npm_node_execpath|npm_execpath)$/iu.test(name)) ||
			HELPER_INJECTION_VARIABLES.has(name.toUpperCase())
		)
			continue;
		entries.push([name, value]);
	}
	const sanitized: NodeJS.ProcessEnv = Object.fromEntries(entries);
	return withDesktopPath(sanitized, nodePath, [], platform, [
		...discoveredDirectories,
		...(platform === "darwin" ? SAFE_PATH : []),
	]);
}

async function resolveLaunchEnvironment(
	options: DesktopLaunchEnvironmentOptions,
): Promise<DesktopLaunchEnvironmentResult> {
	const platform = options.platform ?? process.platform;
	const environment = sanitizeDesktopHelperEnvironment(options.inheritedEnvironment, options.nodePath, [], platform);
	if (
		platform !== "darwin" ||
		options.isolatedLab ||
		options.inheritedEnvironment.QUARTERDECK_AGENT_LAB === "1" ||
		options.mode === "inherit"
	)
		return { source: "inherited", environment };
	// Discovery only reads filesystem metadata using the inherited configuration. It cannot
	// depend on the capture or prevent the app from awaiting its cleanup.
	const directories = discoverDesktopExecutableDirectories(environment, options.executableDiscovery);
	const withDiscovery = async (variables: Readonly<NodeJS.ProcessEnv>): Promise<NodeJS.ProcessEnv> =>
		sanitizeDesktopHelperEnvironment(variables, options.nodePath, await directories, platform);
	if ((options.mode ?? "auto") === "auto") {
		return { source: "inherited", environment: await withDiscovery(options.inheritedEnvironment) };
	}
	let shell: string | null;
	try {
		shell = options.getLoginShell ? options.getLoginShell() : userInfo().shell;
	} catch {
		shell = null;
	}
	if (!shell || !LOGIN_SHELLS.has(shell)) {
		return {
			source: "fallback",
			environment: await withDiscovery(options.inheritedEnvironment),
			failureReason: "unsupported_shell",
			processCleanup: "not_needed",
		};
	}
	const captured = await captureLoginEnvironment(options, shell, environment);
	if (captured.ok) {
		return {
			source: "login-shell",
			environment: await withDiscovery({ ...options.inheritedEnvironment, ...captured.environment }),
		};
	}
	return {
		source: "fallback",
		environment:
			captured.processCleanup === "unconfirmed" ? environment : await withDiscovery(options.inheritedEnvironment),
		failureReason: captured.reason,
		shellExitedBeforeTimeout: captured.shellExitedBeforeTimeout,
		processCleanup: captured.processCleanup,
	};
}

/** Resolve once per application startup; retries and task launches reuse the settled environment. */
export function createDesktopLaunchEnvironmentResolver(
	options: DesktopLaunchEnvironmentOptions,
): () => Promise<DesktopLaunchEnvironmentResult> {
	const startupOptions = { ...options, inheritedEnvironment: { ...options.inheritedEnvironment } };
	let resolution: Promise<DesktopLaunchEnvironmentResult> | null = null;
	return () => {
		resolution ??= resolveLaunchEnvironment(startupOptions);
		return resolution;
	};
}
