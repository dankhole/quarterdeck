import { execFile } from "node:child_process";
import { join } from "node:path";
import { shell } from "electron";
import type { DesktopHostEffectAction, DesktopHostEffectResult } from "../../src/core/api/desktop-runtime-protocol.js";
import {
	buildWindowsProcessArgsCommandLine,
	resolveWindowsCompatibleCommand,
	WindowsCommandResolutionError,
} from "../../src/core/index.js";
import { resolveOpenProjectCommandCandidates } from "../../src/server/open-project.js";

function openFromWindowsExplorer(target: string, parameters = "", workingDirectory = ""): Promise<void> {
	return new Promise((resolve, reject) => {
		// Only the short-lived COM client runs in Quarterdeck's job. Explorer
		// starts the external app; waiting for that app would block Quit/install.
		execFile(
			join(process.resourcesPath, "runtime", "installation-admission.exe"),
			["--quarterdeck-open-desktop-target", target, parameters, workingDirectory],
			{ windowsHide: true, timeout: 15_000, maxBuffer: 4096 },
			(error) => (error ? reject(error) : resolve()),
		);
	});
}

/** The caller must already have admitted this URL at its surface boundary. */
export async function openDesktopExternalUrl(url: string): Promise<void> {
	if (process.platform === "win32") await openFromWindowsExplorer(url);
	else await shell.openExternal(url, { activate: true });
}

export async function openWindowsDesktopEffect(
	action: Exclude<DesktopHostEffectAction, { method: "pick-directory" }>,
): Promise<DesktopHostEffectResult> {
	try {
		if (action.method === "open-external-url") {
			await openFromWindowsExplorer(action.url);
		} else if (action.method === "open-path" || action.targetId === "finder") {
			await openFromWindowsExplorer(action.path);
		} else {
			const [candidate] = resolveOpenProjectCommandCandidates(action.targetId, action.path, "win32");
			if (!candidate) return { status: "failed", reason: "unavailable" };
			const command = resolveWindowsCompatibleCommand(candidate.executable, candidate.args, "win32");
			await openFromWindowsExplorer(
				command.binary,
				command.commandLine ?? buildWindowsProcessArgsCommandLine(command.args),
				action.path,
			);
		}
		return { status: "opened" };
	} catch (error) {
		return {
			status: "failed",
			reason: error instanceof WindowsCommandResolutionError ? "unavailable" : "launch_failed",
		};
	}
}
