import { spawnSync } from "node:child_process";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join, resolve, toNamespacedPath } from "node:path";
import { fileURLToPath } from "node:url";
import { formatWindowsAdmissionBlockers } from "../desktop/scripts/windows-admission-blockers.mjs";
import { buildWindowsAdmission } from "../desktop/scripts/windows-native-admission.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const blockerRefusals = new Set([74, 76, 77]);
const refusalMessages = new Map([
	[73, "Quit Quarterdeck and retry. If it is already closed, check the Windows installation lock."],
	[74, "Windows could not confirm the previous launch exited. Restart Windows and retry; do not delete the launch records."],
	[75, "The Windows launch records could not be validated. Keep them intact for inspection."],
	[76, "Quit Quarterdeck and close any app started from a Quarterdeck task terminal, then retry."],
	[77, "Wait for Quarterdeck and its managed commands to exit, then retry. If it persists, keep the launch records intact for inspection."],
]);

function probeInstalledAdmission(bootstrap, lockPath) {
	return spawnSync(process.execPath, [scriptPath, bootstrap, lockPath], {
		encoding: "utf8", windowsHide: true, timeout: 20_000, maxBuffer: 8192,
	});
}

// An installed GUID-only launcher can keep reporting the same boot forever,
// or reject an observation made by the new verifier. Use this checkout's
// production admission code before touching the linked checkout or npm slot.
async function probeSourceAdmission(lockPath) {
	const directory = await mkdtemp(join(tmpdir(), "quarterdeck-link-admission-"));
	try {
		const verifier = await buildWindowsAdmission(join(directory, "admission.exe"));
		return probeInstalledAdmission(verifier, lockPath);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

/** Advisory preflight, not a lease for either the build or the actual installation. */
export async function assertWindowsLinkAdmissionAvailable(options = {}) {
	if ((options.platform ?? process.platform) !== "win32") return;
	const local = join(options.userHome ?? userInfo().homedir, "AppData", "Local");
	const bootstrap = join(local, "Programs", "Quarterdeck", "Quarterdeck.exe");
	const lockPath = join(local, "Quarterdeck", "installation", "admission.lock");
	try {
		const info = await lstat(bootstrap);
		if (!info.isFile() || info.isSymbolicLink()) throw new Error("The installed launcher must be a regular file.");
	} catch (error) {
		// A fresh install (or a missing app awaiting repair) has no installed
		// verifier. The installer still requires admission from the new candidate.
		if (error.code === "ENOENT") return;
		throw new Error("Cannot inspect the installed Quarterdeck launcher before linking.", { cause: error });
	}
	let result = (options.probe ?? probeInstalledAdmission)(bootstrap, lockPath);
	if (!result.error && (result.status === 74 || result.status === 75))
		result = await (options.probeSource ?? probeSourceAdmission)(lockPath);
	if (result.status === 0 && !result.error) return;
	const message = !result.error && refusalMessages.get(result.status);
	const blockers = message && blockerRefusals.has(result.status) ? formatWindowsAdmissionBlockers(result.stdout) : "";
	throw new Error(`Windows desktop installation is not ready. ${message || "The installed launcher could not check admission. Check the installation and retry."}${blockers}`);
}

if (resolve(process.argv[1] ?? "") === scriptPath) {
	// The supported native acquire command duplicates its lock into its parent.
	// This disposable process owns the handle; Windows closes it on process exit.
	// Do not print the handle, or keep it in the long-lived build process.
	const [bootstrap, lockPath] = process.argv.slice(2);
	if (process.platform !== "win32" || !bootstrap || !lockPath || process.argv.length !== 4) {
		process.exitCode = 1;
	} else {
		const result = spawnSync(toNamespacedPath(bootstrap), ["--quarterdeck-acquire-mutation", lockPath], {
			encoding: "utf8", windowsHide: true, timeout: 15_000, maxBuffer: 8192,
		});
		let lease;
		if (!result.error && result.status === 0) {
			try { lease = JSON.parse(result.stdout); } catch { /* An unsupported response is not success. */ }
		}
		const validLease = [lease?.handle, lease?.birth].every((value) => typeof value === "string" && /^[a-f0-9]{1,16}$/u.test(value));
		process.exitCode = validLease ? 0 : refusalMessages.has(result.status) && !result.error ? result.status : 1;
		if (blockerRefusals.has(process.exitCode) && formatWindowsAdmissionBlockers(result.stdout)) {
			process.stdout.write(result.stdout);
		}
	}
}
