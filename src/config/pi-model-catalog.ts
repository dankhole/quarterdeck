import { type ExecFileException, execFile } from "node:child_process";

import type { RuntimePiModelsResponse } from "../core/api/pi-models.js";
import { runtimePiModelsResponseSchema } from "../core/api/pi-models.js";
import { armChildProcessTimeout, type ChildProcessTimeoutGuard } from "../core/process-termination.js";
import { assertRuntimeProcessLaunchAdmission } from "../core/runtime-process-launch-admission.js";
import { resolveWindowsCompatibleCommand } from "../core/windows-cmd-launch.js";
import { AgentCommandUnavailableError, resolveAgentCommandForLaunch } from "./agent-registry.js";
import { preparePiModelDiscovery } from "./pi-model-discovery.js";
import { PiModelDiscoveryError, piDiscoveryExit } from "./pi-model-discovery-error.js";
import type { RuntimeConfigState } from "./runtime-config-normalizers.js";

/** Validate the isolated discovery response; never forward native model objects or raw errors. */
export function parsePiModelCatalog(stdout: string): RuntimePiModelsResponse {
	let value: unknown;
	try {
		value = JSON.parse(stdout);
	} catch {
		throw new PiModelDiscoveryError("format");
	}
	const parsed = runtimePiModelsResponseSchema.pick({ models: true }).safeParse(value);
	if (!parsed.success) throw new PiModelDiscoveryError("format");
	const seen = new Set<string>();
	return {
		models: parsed.data.models.filter((model) => {
			const key = JSON.stringify(model);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		}),
	};
}

function readPiModelCatalog(binary: string, args: string[], cwd: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const command = resolveWindowsCompatibleCommand(binary, args);
		assertRuntimeProcessLaunchAdmission();
		let settled = false;
		let guard: ChildProcessTimeoutGuard | null = null;
		const finish = (error: ExecFileException | null, stdout: string): void => {
			if (settled) return;
			settled = true;
			guard?.settle();
			// Process errors can contain arguments and stderr. Use only allowlisted exit codes.
			if (guard?.isTimedOut() || error?.code === piDiscoveryExit.timeout) {
				reject(new PiModelDiscoveryError("timeout"));
			} else if (error) {
				const reason =
					error.code === piDiscoveryExit.settings
						? "settings"
						: error.code === piDiscoveryExit.catalog
							? "catalog"
							: "launch";
				reject(new PiModelDiscoveryError(reason));
			} else resolve(stdout);
		};
		const child = execFile(
			command.binary,
			command.args,
			{
				cwd,
				encoding: "utf8",
				windowsHide: true,
				maxBuffer: 1024 * 1024,
				env: { ...process.env, PI_OFFLINE: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
			},
			(error, stdout) => finish(error, stdout),
		);
		child.stdin?.end();
		if (!settled) guard = armChildProcessTimeout(child, 5_000, { onAbandoned: () => finish(null, "") });
	});
}

/** Metadata only: no prompt/session, custom task arguments, executable resources, installs, or model requests. */
export async function loadPiModelCatalog(
	config: RuntimeConfigState,
	cwd: string,
	dependencies: {
		resolveCommand?: typeof resolveAgentCommandForLaunch;
	} = {},
): Promise<RuntimePiModelsResponse> {
	let command: Awaited<ReturnType<typeof resolveAgentCommandForLaunch>>;
	try {
		command = await (dependencies.resolveCommand ?? resolveAgentCommandForLaunch)({
			...config,
			selectedAgentId: "pi",
		});
	} catch (error) {
		const reason = error instanceof AgentCommandUnavailableError ? error.reason : undefined;
		switch (reason) {
			case "unsupported_version":
				throw new PiModelDiscoveryError("version");
			case "missing":
				throw new PiModelDiscoveryError("missing");
			case "probe_timeout":
				throw new PiModelDiscoveryError("timeout");
			default:
				throw new PiModelDiscoveryError("probe");
		}
	}
	// Do not forward configured launch arguments: they may load code or contain prompts/credentials.
	// --list-models ignores enabledModels. Use this installation's native settings and scope resolver instead.
	const discovery = await preparePiModelDiscovery(command.binary, cwd);
	const stdout = await readPiModelCatalog(discovery.binary, discovery.args, cwd).catch((error: unknown) => {
		if (error instanceof PiModelDiscoveryError) throw error;
		throw new PiModelDiscoveryError("launch");
	});
	return parsePiModelCatalog(stdout);
}
