import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdtemp, readdir, readFile, realpath, rm, statfs } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve, toNamespacedPath } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { formatWindowsAdmissionBlockers } from "../desktop/scripts/windows-admission-blockers.mjs";
import { hasWindowsStorageReserve, safeWindowsDirectoryEntries, windowsDispatcherCapabilities, windowsDispatcherNames, windowsInstallationLimits } from "../desktop/scripts/windows-installation-policy.mjs";
import { buildWindowsAdmission } from "../desktop/scripts/windows-native-admission.mjs";
import { checkMissingWindowsReceipt, readWindowsLinkTarget, windowsGenerationId, windowsRepairGuidance } from "./managed-installation-guard.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const blockerRefusals = new Set([74, 76, 77]);
const refusalMessages = new Map([
	[73, "Quit Quarterdeck and retry. If it is already closed, check the Windows installation lock."],
	[74, "Windows could not confirm the previous launch exited. Restart Windows (not Shut down), then retry. Do not delete the launch records."],
	[75, "The Windows launch records could not be validated. Keep them intact for inspection."],
	[76, "Quit Quarterdeck, let its helpers or another installer finish, then retry from a terminal outside Quarterdeck."],
	[77, "Wait for the previous launch to finish cleanup, then retry. If it persists, keep the launch records intact for inspection."],
]);

function probeInstalledAdmission(bootstrap, lockPath) {
	return spawnSync(process.execPath, [scriptPath, bootstrap, lockPath], {
		encoding: "utf8", windowsHide: true, timeout: 20_000, maxBuffer: 8192,
	});
}

// A closed window can precede release of active-use admission. Repeat
// only explicit contention refusals, never an ambiguous lease response.
// Each native probe already waits up to two seconds on current launchers.
async function waitForAdmission(probe) {
	const deadline = performance.now() + 15_000;
	let result = await probe();
	for (let retry = 0; retry < 5 && !result.error && (result.status === 76 || result.status === 77); retry++) {
		if (performance.now() >= deadline) break;
		if (retry === 0) console.log("Waiting for Quarterdeck to release Windows installation access. This check is for changing the installation, not opening it.");
		await delay(250);
		result = await probe();
	}
	return result;
}

// Legacy and missing installations must not supply any executable. Reuse one
// source verifier for both advisory probes; the installer holds the real leases.
async function probeSourceAdmission(locks, probeSource) {
	async function check(probe) {
		for (const lock of locks) requireAdmission(await probe(lock));
	}
	if (probeSource) return check(probeSource);
	const directory = await mkdtemp(join(tmpdir(), "quarterdeck-link-admission-"));
	try {
		const verifier = await buildWindowsAdmission(join(directory, "admission.exe"));
		await check((lock) => waitForAdmission(() => probeInstalledAdmission(verifier, lock)));
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

// Allow the maximum expanded app (3 GiB) plus the installer's 1 GiB reserve.
// The installer still checks actual staging, retirement budgets and free space
// under admission. Never assume any earlier version can be removed.
async function checkLinkStorage(directory, inspect) {
	const guidance = `Free at least 4 GiB on the Windows installation drive before relinking. To reclaim retained builds, close commands using them and run quarterdeck desktop install with the owning CLI. ${windowsRepairGuidance}`;
	let path = directory;
	for (;;) {
		try {
			const disk = await inspect(path, { bigint: true });
			if (!hasWindowsStorageReserve(disk, "before-staging")) throw new Error("Insufficient free space.");
			return;
		} catch (error) {
			// Before first installation, the Programs directory need not exist.
			if (error.code !== "ENOENT" || dirname(path) === path)
				throw new Error(`Windows installation storage is full or could not be verified. ${guidance}`, { cause: error });
			path = dirname(path);
		}
	}
}

const retentionGuidance = `Windows cannot verify room for the previous build (eight retained builds or 6 GiB maximum). Close commands using earlier builds, run quarterdeck desktop install with the owning CLI to reclaim verified builds, then retry npm run link. ${windowsRepairGuidance}`;
class RetentionLimitError extends Error {}
const layoutGuidance = `Windows cannot verify the installation layout before linking. ${windowsRepairGuidance}`;

async function entries(path, device, optional = false) {
	const info = await lstat(path).catch((error) => {
		if (optional && error.code === "ENOENT") return null;
		throw error;
	});
	if (!info) return [];
	if (!info.isDirectory() || info.dev !== device ||
		(process.platform === "win32" && (await realpath(path)).toLowerCase() !== path.toLowerCase()))
		throw new Error("Invalid installation directory.");
	const items = await readdir(path, { withFileTypes: true });
	if (!safeWindowsDirectoryEntries(items)) throw new Error("Unsafe installation entry.");
	return items;
}

async function payloadBytes(payload, device, inspectFile) {
	let count = 1; // The installer's inventory includes the payload root.
	let bytes = 0;
	async function visit(directory) {
		for (const entry of await entries(directory, device)) {
			const path = join(directory, entry.name);
			if (++count > windowsInstallationLimits.inventoryEntries || path.length > windowsInstallationLimits.pathLength) throw new Error("Invalid payload size.");
			if (entry.isDirectory()) await visit(path);
			else {
				const info = await inspectFile(path);
				if (!info.isFile() || info.nlink !== 1 || info.dev !== device) throw new Error("Invalid payload file.");
				bytes += info.size;
				if (!Number.isSafeInteger(bytes) || bytes > windowsInstallationLimits.payloadBytes) throw new Error("Invalid payload size.");
			}
		}
	}
	await visit(payload);
	return bytes;
}

// Recheck only the selected host and its physical path after admission, not
// the entire inventory. An occupied but incomplete payload is never missing.
async function verifySelectedHost(appPath, selector, device) {
	try {
		let path = appPath;
		for (const name of ["versions", selector.installId, "app", "host", "Quarterdeck.exe"]) {
			if (!(await entries(path, device)).some((entry) => entry.name === name)) throw new Error("The selected app is incomplete.");
			path = join(path, name);
		}
		const info = await lstat(path);
		if (!info.isFile() || info.nlink !== 1 || info.dev !== device || !info.size || info.size > windowsInstallationLimits.payloadBytes)
			throw new Error("Invalid selected Windows host.");
		const hash = createHash("sha256");
		for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) hash.update(chunk);
		if (hash.digest("hex") !== selector.hostSha256) throw new Error("The selected Windows host changed.");
	} catch (error) {
		throw new Error(layoutGuidance, { cause: error });
	}
}

async function checkRetention({ root, appPath, appPresent, installation }, device, inspectFile) {
	const selected = installation?.selector?.installId;
	const records = await entries(join(root, "retired"), device, true);
	const retired = new Set();
	for (const entry of records) {
		const info = await lstat(join(root, "retired", entry.name));
		if (!info.isFile() || info.nlink !== 1 || info.dev !== device) throw new Error("Invalid retirement record.");
		if (entry.name.startsWith(".json-") && windowsGenerationId.test(entry.name.slice(6))) continue;
		const id = entry.name.slice(0, -5);
		if (!entry.name.endsWith(".json") || !windowsGenerationId.test(id) || id === selected)
			throw new Error("Unknown retirement record.");
		retired.add(id);
	}
	// Link cannot collect under admission. Charge every published record and the current selection.
	if (retired.size + Number(!!selected) > windowsInstallationLimits.retiredBuilds) throw new RetentionLimitError(retentionGuidance);
	const generations = await entries(join(root, "generations"), device, !selected);
	const versions = appPresent ? await entries(join(appPath, "versions"), device, !selected) : [];
	for (const { name } of [...generations, ...versions]) {
		if (name !== selected && !retired.has(name)) throw new Error("Unaccounted Windows generation.");
	}
	if (selected && !generations.some(({ name }) => name === selected)) throw new Error("Missing selected generation.");
	if (selected && appPresent) {
		const stable = await entries(appPath, device);
		if (stable.length !== windowsDispatcherNames.length + 1 || (versions.length && !versions.some(({ name }) => name === selected)) ||
			![...windowsDispatcherNames, "versions"].every((name) => stable.some((entry) => entry.name === name)))
			throw new Error("Invalid stable Windows app layout.");
	}
	let missing = selected && !versions.length ? (appPresent ? "versions" : "public") : null;
	let total = 0;
	for (const { name } of versions) {
		const version = join(appPath, "versions", name);
		const contents = await entries(version, device);
		// An interrupted collection can leave just the record or an empty wrapper.
		if (!contents.length) {
			if (name === selected) missing = "wrapper";
			continue;
		}
		if (contents.length !== 1 || contents[0].name !== "app") throw new Error("Invalid Windows version layout.");
		total += await payloadBytes(join(version, "app"), device, inspectFile);
		if (total > windowsInstallationLimits.retainedBytes) throw new RetentionLimitError(retentionGuidance);
	}
	if (missing && (records.length || generations.length !== 1 || versions.length > 1))
		throw new Error("The missing installation has unrelated or retired records.");
	return missing;
}

async function verifyDispatchers(appPath, selector, device, purpose) {
	let forwardsSelector = true;
	try {
		for (const name of windowsDispatcherNames) {
			const path = join(appPath, name);
			const info = await lstat(path);
			if (!info.isFile() || info.nlink !== 1 || info.dev !== device || info.size > windowsInstallationLimits.dispatcherBytes)
				throw new Error("Invalid Windows dispatcher file.");
			const bytes = await readFile(path);
			const capabilities = windowsDispatcherCapabilities(bytes);
			if (!capabilities.supportsSelector || createHash("sha256").update(bytes).digest("hex") !== selector.dispatcherSha256)
				throw new Error("The Windows dispatcher does not match the installation selector.");
			if (!capabilities.forwardsSelector) forwardsSelector = false;
		}
	} catch (error) {
		throw new Error(`Cannot inspect the installed Quarterdeck launcher before linking. ${windowsRepairGuidance}`, { cause: error });
	}
	// Missing-payload repair drains and removes the verified remnants instead of retaining them.
	if (purpose === "retain" && !forwardsSelector)
		throw new Error("The installed Windows launcher cannot forward the selector digest. Quit Quarterdeck and finish all commands using its builds. From an external terminal, run quarterdeck desktop uninstall with the owning CLI, then rerun npm run link to install the new launcher.");
}

// Mirror the narrow missing-state boundary in windows-missing-installation.ts.
// Permanent locks and unpublished reservations can survive earlier generations;
// published launch evidence must be resolved by the corresponding native probe.
async function checkMissingRemnants({ root, appPath, appPresent, installation }, device, arch, drained) {
	const { selector, receipt } = installation;
	const programs = dirname(appPath);
	// Programs itself may be absent; the installer creates it before admission.
	// Do not call a case/trailing-dot alias an absent directory on Windows.
	const parent = await lstat(programs).catch((error) => {
		if (!appPresent && error.code === "ENOENT") return null;
		throw error;
	});
	const directoryToCheck = parent ? programs : dirname(programs);
	const publicName = parent ? "QUARTERDECK" : "PROGRAMS";
	const aliases = (await readdir(directoryToCheck, { withFileTypes: true }))
		.filter(({ name }) => name.replace(/[ .]+$/u, "").toUpperCase() === publicName);
	if ((parent ?? await lstat(directoryToCheck)).dev !== device || aliases.length !== Number(appPresent) ||
		(appPresent && (aliases[0].name !== "Quarterdeck" || !aliases[0].isDirectory())))
		throw new Error("Ambiguous public Windows app path.");
	if (appPresent) await verifyDispatchers(appPath, selector, device, "remove");
	const verifyFile = async (path) => {
		const info = await lstat(path);
		if (!info.isFile() || info.nlink !== 1 || info.dev !== device) throw new Error("Invalid Windows repair evidence.");
	};
	for (const { name } of await entries(root, device)) {
		if (name === "generations" || name === "retired") continue;
		if (name !== "managed-installation.json") {
			const match = /^(?:admission|generation-([a-f0-9-]{36}))\.lock(?:\.(pending-launch|launch)-\{[A-F0-9]{8}-(?:[A-F0-9]{4}-){3}[A-F0-9]{12}\})?$/u.exec(name);
			if (!match || (match[1] && !windowsGenerationId.test(match[1])) ||
				(match[2] === "launch" && (drained || (match[1] && match[1] !== selector.installId))))
				throw new Error("Unresolved Windows installation evidence.");
		}
		await verifyFile(join(root, name));
	}
	const directory = join(root, "generations", selector.installId);
	const expected = receipt.release ? ["receipt.json", "release-manifest.json"] : ["receipt.json"];
	const metadata = await entries(directory, device);
	if (metadata.length !== expected.length || metadata.some(({ name }) => !expected.includes(name)))
		throw new Error("Unexpected Windows generation records.");
	for (const name of expected) await verifyFile(join(directory, name));
	await checkMissingWindowsReceipt(installation, directory, arch);
}

/** Advisory preflight, not a lease for either the build or the actual installation. */
export async function assertWindowsLinkAdmissionAvailable(options = {}) {
	if ((options.platform ?? process.platform) !== "win32") return;
	const userHome = options.userHome ?? userInfo().homedir;
	const target = await readWindowsLinkTarget(userHome, options.expectedPredecessor);
	const { root, appPath, installation, predecessor } = target;
	const lockPath = join(root, "admission.lock");
	await checkLinkStorage(dirname(appPath), options.inspectStorage ?? statfs);
	const metadata = await lstat(root).catch((error) => {
		if (!installation && error.code === "ENOENT") return null;
		throw error;
	});
	if (!metadata) return; // First install: no app and no retained admission evidence.
	const inspectLayout = async (current, drained) => {
		try {
			const missing = await checkRetention(current, metadata.dev, options.inspectPayloadFile ?? lstat);
			if (missing) await checkMissingRemnants(current, metadata.dev, options.arch ?? process.arch, drained);
			return missing;
		} catch (error) {
			if (error instanceof RetentionLimitError) throw error;
			throw new Error(layoutGuidance, { cause: error });
		}
	};
	const missing = await inspectLayout(target, false);
	const selector = installation?.selector;
	if (missing) {
		try {
			await probeSourceAdmission([lockPath, join(root, `generation-${selector.installId}.lock`)], options.probeSource);
		} catch (error) {
			throw new Error(`${error.message} ${windowsRepairGuidance}`, { cause: error });
		}
		// Compilation and drain checks may take long enough for space or evidence to change.
		await checkLinkStorage(dirname(appPath), options.inspectStorage ?? statfs);
		const current = await readWindowsLinkTarget(userHome, predecessor);
		if (await inspectLayout(current, true) !== missing)
			throw new Error(`The missing Windows app changed during admission. ${windowsRepairGuidance}`);
		return;
	}
	if (!selector) return probeSourceAdmission([lockPath], options.probeSource);
	await verifySelectedHost(appPath, selector, metadata.dev);
	const probe = options.probe ?? probeInstalledAdmission;
	const result = await waitForAdmission(async () => {
		await readWindowsLinkTarget(userHome, predecessor);
		await verifyDispatchers(appPath, selector, metadata.dev, "retain");
		return probe(join(appPath, "Quarterdeck.exe"), lockPath);
	});
	if (!result.error && (result.status === 74 || result.status === 75))
		await probeSourceAdmission([lockPath], options.probeSource);
	else requireAdmission(result);
	// A successful probe (including fallback compilation) does not pin files.
	await readWindowsLinkTarget(userHome, predecessor);
	await verifySelectedHost(appPath, selector, metadata.dev);
	await verifyDispatchers(appPath, selector, metadata.dev, "retain");
}

function requireAdmission(result) {
	if (result.status === 0 && !result.error) return;
	const message = !result.error && refusalMessages.get(result.status);
	const blockers = message && blockerRefusals.has(result.status) ? formatWindowsAdmissionBlockers(result.stdout) : "";
	throw new Error(`Windows cannot change the desktop installation right now. If quarterdeck desktop status reports ready with no pending work, run quarterdeck to open the installed build without relinking. ${message || "The Windows verifier could not check admission. Check the installation and retry."}${blockers}`);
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
		const validLease = [lease?.handle, lease?.birth].every((value) => typeof value === "string" && /^[a-f0-9]{1,16}$/u.test(value) && !/^0+$/u.test(value)) && Object.keys(lease).length === 2;
		process.exitCode = validLease ? 0 : refusalMessages.has(result.status) && !result.error ? result.status : 1;
		if (blockerRefusals.has(process.exitCode) && formatWindowsAdmissionBlockers(result.stdout)) {
			process.stdout.write(result.stdout);
		}
	}
}
