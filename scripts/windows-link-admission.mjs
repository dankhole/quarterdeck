import { spawnSync } from "node:child_process";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve, toNamespacedPath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { formatWindowsAdmissionBlockers } from "../desktop/scripts/windows-admission-blockers.mjs";
import { buildWindowsAdmission } from "../desktop/scripts/windows-native-admission.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const blockerRefusals = new Set([74, 76, 77]);
const refusalMessages = new Map([
	[73, "Quit Quarterdeck and retry. If it is already closed, check the Windows installation lock."],
	[74, "Windows could not confirm the previous launch exited. Restart Windows (not Shut down), then retry. Do not delete the launch records."],
	[75, "The Windows launch records could not be validated. Keep them intact for inspection."],
	[76, "Quit Quarterdeck and close any app started from a Quarterdeck task terminal normally. Retry from a terminal outside Quarterdeck."],
	[77, "Wait for Quarterdeck and its managed commands to exit, then retry. If it persists, keep the launch records intact for inspection."],
]);

function probeInstalledAdmission(bootstrap, lockPath) {
	return spawnSync(process.execPath, [scriptPath, bootstrap, lockPath], {
		encoding: "utf8", windowsHide: true, timeout: 20_000, maxBuffer: 8192,
	});
}

// A closed window can precede the last job exit by several seconds. Repeat
// only explicit contention refusals, never an ambiguous lease response.
// Each native probe already waits up to two seconds on current launchers.
async function waitForAdmission(probe) {
	const deadline = performance.now() + 15_000;
	let result = await probe();
	for (let retry = 0; retry < 5 && !result.error && (result.status === 76 || result.status === 77); retry++) {
		if (performance.now() >= deadline) break;
		if (retry === 0) console.log("Waiting for Quarterdeck and its commands to exit. Close any apps started from task terminals normally; leave the launcher running for cleanup.");
		await delay(250);
		result = await probe();
	}
	return result;
}

// An installed GUID-only launcher can keep reporting the same boot forever,
// or reject an observation made by the new verifier. Use this checkout's
// production admission code before touching the linked checkout or npm slot.
async function probeSourceAdmission(lockPath) {
	const directory = await mkdtemp(join(tmpdir(), "quarterdeck-link-admission-"));
	try {
		const verifier = await buildWindowsAdmission(join(directory, "admission.exe"));
		return await waitForAdmission(() => probeInstalledAdmission(verifier, lockPath));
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
	let installed = true;
	try {
		const info = await lstat(bootstrap);
		if (!info.isFile() || info.isSymbolicLink()) throw new Error("The installed launcher must be a regular file.");
	} catch (error) {
		if (error.code !== "ENOENT")
			throw new Error("Cannot inspect the installed Quarterdeck launcher before linking.", { cause: error });
		// During interrupted replacement the app can be absent even though
		// the permanent lock and launch evidence still protect this install.
		installed = false;
		try {
			const metadata = await lstat(dirname(lockPath));
			if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("Invalid installation directory.");
		} catch (cause) {
			if (cause.code === "ENOENT") return; // first install: no admission directory yet
			throw new Error("Cannot inspect Windows installation metadata before linking.", { cause });
		}
	}
	const probe = options.probe ?? probeInstalledAdmission;
	let result = installed ? await waitForAdmission(() => probe(bootstrap, lockPath)) : null;
	if (!installed || (!result.error && (result.status === 74 || result.status === 75)))
		result = await (options.probeSource ?? probeSourceAdmission)(lockPath);
	if (result.status === 0 && !result.error) return;
	const message = !result.error && refusalMessages.get(result.status);
	const blockers = message && blockerRefusals.has(result.status) ? formatWindowsAdmissionBlockers(result.stdout) : "";
	throw new Error(`Windows desktop installation is not ready. ${message || "The Windows verifier could not check admission. Check the installation and retry."}${blockers}`);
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
