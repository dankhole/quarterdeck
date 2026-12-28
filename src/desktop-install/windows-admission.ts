import { execFile } from "node:child_process";
import { dirname, win32 } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { formatWindowsAdmissionBlockers } from "../../desktop/scripts/windows-admission-blockers.mjs";
import { ensurePrivateDirectory } from "../core/private-directory.js";
import { DesktopInstallationError } from "./errors.js";
import { validateDesktopDirectoryAncestors } from "./path-safety.js";
import { prepareWindowsMutationHelper } from "./windows-mutation-helper.js";

const execute = promisify(execFile);
// Native release requires both the duplicated handle and installer birth to be nonzero.
const leaseIdentity = z.string().regex(/^(?!0+$)[a-f0-9]{1,16}$/u);
const leaseSchema = z.strictObject({ handle: leaseIdentity, birth: leaseIdentity });

const blockerRefusals = new Set([74, 76, 77]);

// Only explicit native refusals prove no mutation handle was duplicated. Map
// these codes rather than forwarding arbitrary stderr from the helper.
const mutationRefusals = new Map<number, { code: DesktopInstallationError["code"]; message: string }>([
	[
		73,
		{
			code: "incomplete_installation",
			message:
				"Windows could not verify the Quarterdeck installation lock or acquire exclusive access. Check the installation and retry.",
		},
	],
	[
		74,
		{
			code: "installation_in_use",
			message:
				"Windows could not prove that a previous Quarterdeck launch and its managed commands exited. Restart Windows and retry. Do not delete the launch markers.",
		},
	],
	[
		75,
		{
			code: "incomplete_installation",
			message:
				"Quarterdeck could not validate the Windows launch records. Keep the installation metadata intact for inspection.",
		},
	],
	[
		76,
		{
			code: "installation_in_use",
			message:
				"Quarterdeck or a managed command still holds the installation lock. Quit Quarterdeck, close any app started from a task terminal, and retry.",
		},
	],
	[
		77,
		{
			code: "installation_in_use",
			message:
				"A Windows launch record is still in use or could not be opened. Wait for Quarterdeck and its managed commands to exit, then retry. If the error persists, keep the record intact for inspection.",
		},
	],
]);

/** The duplicated kernel handle belongs to this Node process, never to a lock-server lifetime. */
export async function acquireWindowsDesktopMutation(bootstrap: string, lockPath: string): Promise<() => Promise<void>> {
	const metadata = dirname(lockPath);
	await validateDesktopDirectoryAncestors(metadata);
	await ensurePrivateDirectory(metadata);
	const helper = await prepareWindowsMutationHelper(metadata, bootstrap);
	const retained = win32.toNamespacedPath(helper.path);
	let lease: z.infer<typeof leaseSchema>;
	try {
		const { stdout } = await execute(retained, ["--quarterdeck-acquire-mutation", lockPath], {
			windowsHide: true,
			timeout: 15000,
			maxBuffer: 4096,
		});
		lease = leaseSchema.parse(JSON.parse(stdout));
	} catch (error) {
		// A crash after duplication intentionally retains admission until Node exits.
		// Preserve the copied helper for an ambiguous acquisition, rather than guessing a handle.
		const nativeCode = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
		const refusal = typeof nativeCode === "number" ? mutationRefusals.get(nativeCode) : undefined;
		if (refusal) await helper.remove();
		const guidance =
			refusal &&
			typeof nativeCode === "number" &&
			blockerRefusals.has(nativeCode) &&
			typeof error === "object" &&
			error !== null &&
			"stdout" in error
				? formatWindowsAdmissionBlockers(error.stdout)
				: "";
		throw new DesktopInstallationError(
			refusal?.code ?? "incomplete_installation",
			(refusal?.message ??
				"The Windows admission helper could not confirm installation access. Check the installation and retry.") +
				guidance,
		);
	}
	const acquired = lease;
	let releaseOperation: Promise<void> | undefined;
	return () => {
		// Never retry a numeric OS handle after an ambiguous close: it could have
		// been reused. Concurrent and repeated releases share the same outcome.
		releaseOperation ??= (async () => {
			await helper.verify();
			await execute(retained, ["--quarterdeck-release-mutation", lockPath, acquired.handle, acquired.birth], {
				windowsHide: true,
				timeout: 15000,
				maxBuffer: 4096,
			});
			await helper.remove();
		})();
		return releaseOperation;
	};
}
