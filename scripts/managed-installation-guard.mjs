import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { desktopResourcePathsForPlatform, WINDOWS_ADMISSION_ISOLATION_PATH } from "../desktop/scripts/desktop-resource-paths.mjs";
import { releaseBuildSettings } from "../desktop/scripts/release-policy.mjs";
import { validateBuildManifest } from "./build-manifest.mjs";

const maximumReceiptBytes = 128 * 1024;
export const windowsRepairGuidance = "Keep installation records intact. After resolving the conflict, use the owning CLI with a matching packaged app: quarterdeck desktop install --from <candidate>.";
export const windowsGenerationId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

function validPath(value) {
	return typeof value === "string" && value.length <= 4096 && !value.includes("\0") && isAbsolute(value);
}

function receiptOwnership(receipt) {
	// This dependency-free preflight reads ownership, not artifact integrity. The
	// shared installer and launch admission still validate the complete receipt.
	if (
		!receipt || receipt.schemaVersion !== 2 || receipt.managedBy !== "quarterdeck-npm" ||
		!["local", "release"].includes(receipt.source) || !receipt.owner ||
		!["link", "npm"].includes(receipt.owner.kind) ||
		![receipt.owner.packageRoot, receipt.owner.packageSlot, receipt.owner.prefix].every(validPath)
	) throw new Error("The managed desktop installation receipt has invalid ownership metadata.");
	return receipt.owner;
}

async function canonicalPath(path) {
	try {
		return await realpath(path);
	} catch (error) {
		// Resolve surviving ancestors even when a recorded owner or slot vanished.
		if (error.code === "ENOENT") {
			const absolute = resolve(path);
			const parent = dirname(absolute);
			return parent === absolute ? absolute : join(await canonicalPath(parent), basename(absolute));
		}
		throw error;
	}
}

async function canonicalPackageSlot(path) {
	// Resolve the directory, not the final symlink: relinking replaces this slot.
	return join(await canonicalPath(dirname(path)), basename(path));
}

async function readMetadata(path, info) {
	if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > maximumReceiptBytes)
		throw new Error("Installation metadata must be a bounded, unlinked regular file.");
	const bytes = await readFile(path);
	if (bytes.length !== info.size) throw new Error("Installation metadata changed while reading.");
	return bytes;
}

// Keep this dependency-free mirror of windows-selection.ts usable before npm ci.
// Canonical bytes also reject extra or duplicate keys and ambiguous JSON encodings.
function windowsSelector(bytes, value) {
	const { schemaVersion, installId, receiptSha256, dispatcherSha256, hostSha256 } = value;
	const selector = { schemaVersion, installId, receiptSha256, dispatcherSha256, hostSha256 };
	if (
		schemaVersion !== 3 || typeof installId !== "string" ||
		!windowsGenerationId.test(installId) ||
		![receiptSha256, dispatcherSha256, hostSha256].every((hash) => typeof hash === "string" && /^[a-f0-9]{64}$/u.test(hash)) ||
		!bytes.equals(Buffer.from(`${JSON.stringify(selector, null, "\t")}\n`))
	) throw new Error("Invalid Windows installation selector.");
	return selector;
}

async function inspectOptional(path) {
	try {
		return await lstat(path);
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
}

export async function readManagedBuildOwner(receiptPath, platform, userHome) {
	const root = dirname(receiptPath);
	if (platform === "win32" && await inspectOptional(join(root, "transaction.json"))) {
		throw new Error("A Windows desktop transaction is pending. Complete quarterdeck desktop install or the interrupted uninstall before rebuilding or relinking.");
	}
	try {
		const info = await inspectOptional(receiptPath);
		if (!info) return null;
		const bytes = await readMetadata(receiptPath, info);
		const value = JSON.parse(bytes.toString("utf8"));
		if (platform !== "win32") return { owner: receiptOwnership(value) };
		const appPath = join(userHome, "AppData", "Local", "Programs", "Quarterdeck");
		const digest = createHash("sha256").update(bytes).digest("hex");
		if (value?.schemaVersion !== 3) {
			if (value?.appPath !== appPath) throw new Error("Legacy receipt names another app.");
			return { owner: receiptOwnership(value), version: value.version, predecessor: `legacy:${digest}` };
		}
		const selector = windowsSelector(bytes, value);
		const generations = join(root, "generations");
		const generation = join(generations, selector.installId);
		for (const directory of [root, generations, generation]) {
			if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid generation metadata directory.");
		}
		const selectedPath = join(generation, "receipt.json");
		const selected = await readMetadata(selectedPath, await lstat(selectedPath));
		if (createHash("sha256").update(selected).digest("hex") !== selector.receiptSha256)
			throw new Error("Selected receipt digest mismatch.");
		const receipt = JSON.parse(selected.toString("utf8"));
		if (receipt.installId !== selector.installId || receipt.appPath !== appPath)
			throw new Error("Selected receipt identity mismatch.");
		return { owner: receiptOwnership(receipt), version: receipt.version, receipt, selector, predecessor: `selector:${digest}` };
	} catch (error) {
		const guidance = platform === "win32" ? ` ${windowsRepairGuidance}` : "";
		throw new Error(`Cannot verify the managed desktop installation receipt at ${receiptPath}. Resolve the invalid or unreadable receipt before rebuilding or relinking.${guidance}`, { cause: error });
	}
}

// An absent selector is not permission to run a launcher found in Programs.
// Only the candidate installer can establish ownership of a new installation.
export async function readWindowsLinkTarget(userHome = userInfo().homedir, expectedPredecessor) {
	const local = join(userHome, "AppData", "Local");
	const root = join(local, "Quarterdeck", "installation");
	const appPath = join(local, "Programs", "Quarterdeck");
	for (const path of [local, dirname(root), root, dirname(appPath), appPath]) {
		const info = await inspectOptional(path);
		if (info && (!info.isDirectory() || info.isSymbolicLink() ||
			(process.platform === "win32" && (await realpath(path)).toLowerCase() !== path.toLowerCase())))
			throw new Error(`Cannot verify the Windows installation directories before linking. ${windowsRepairGuidance}`);
	}
	const installation = await readManagedBuildOwner(join(root, "managed-installation.json"), "win32", userHome);
	const predecessor = installation?.predecessor ?? "absent";
	if (expectedPredecessor !== undefined && expectedPredecessor !== predecessor)
		throw new Error("The Windows installation changed while linking. Check the selected app and owning CLI before retrying.");
	const appPresent = !!(await inspectOptional(appPath));
	if (!installation && appPresent)
		throw new Error(`An unmanaged app occupies ${appPath}. Move it aside explicitly before linking.`);
	return { root, appPath, appPresent, installation, predecessor };
}

// With no payload to inspect, require the receipt to identify one exact local
// build or a digest-bound Windows release. The journal owner revalidates the
// complete schemas, ownership and physical file identities under both locks.
export async function checkMissingWindowsReceipt({ receipt, selector }, directory, arch) {
	const { owner, version, buildId, release } = receipt;
	const identity = validateBuildManifest(owner.identity);
	const onlyFields = (value, fields) => Object.keys(value).every((key) => fields.includes(key));
	if (!onlyFields(receipt, [
		"schemaVersion", "managedBy", "installId", "version", "arch", "source", "distributionMode", "appPath", "bundleId", "buildId",
		"appAsarSha256", "appTreeSha256", "windowsAppFingerprint", "windowsLauncherSha256", "windowsAdmissionIsolationSha256", "desktopLaunchProtocolVersion",
		"updatesEnabled", "owner", "signing", "release",
	]) || !onlyFields(owner, ["kind", "packageSlot", "packageRoot", "prefix", "identity"]) ||
		!onlyFields(identity, ["schemaVersion", "version", "buildId", "sourceSha", "sourceDirty"]) ||
		!onlyFields(receipt.signing, ["verified", "teamId"]) ||
		(release && !onlyFields(release, ["manifestSha256", "containerName", "containerSha256", "sourceSha"])))
		throw new Error("Unexpected Windows repair metadata.");
	versionParts(version);
	const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
	if (receipt.arch !== arch || identity.version !== version || !windowsGenerationId.test(buildId) ||
		receipt.bundleId !== "io.github.dankhole.quarterdeck" || receipt.desktopLaunchProtocolVersion !== 1 ||
		receipt.updatesEnabled !== false || receipt.signing?.verified !== false || receipt.signing.teamId !== null ||
		!hash(receipt.appAsarSha256) || !hash(receipt.appTreeSha256) ||
		(receipt.windowsLauncherSha256 !== undefined && !hash(receipt.windowsLauncherSha256)) ||
		(receipt.windowsAdmissionIsolationSha256 !== undefined && (receipt.source !== "local" || !hash(receipt.windowsAdmissionIsolationSha256))) ||
		(receipt.windowsAppFingerprint !== undefined && !hash(receipt.windowsAppFingerprint)))
		throw new Error("Invalid missing Windows build identity.");
	if (receipt.source === "local") {
		if (release !== null || identity.buildId !== buildId || (receipt.distributionMode ?? "local") !== "local")
			throw new Error("Mismatched local Windows build.");
		return;
	}
	const path = join(directory, "release-manifest.json");
	const bytes = await readMetadata(path, await lstat(path));
	if (createHash("sha256").update(bytes).digest("hex") !== release?.manifestSha256)
		throw new Error("Mismatched Windows release manifest.");
	const manifest = JSON.parse(bytes.toString("utf8"));
	const name = `Quarterdeck-${version}-win32-${arch}.zip`;
	const archives = manifest.artifacts.filter((artifact) => artifact.path === name);
	const policy = releaseBuildSettings({ QUARTERDECK_DESKTOP_DISTRIBUTION: "windows-unsigned" }, version, "win32");
	if (receipt.distributionMode !== "windows-unsigned" || manifest.distribution !== receipt.distributionMode ||
		Object.entries(policy).some(([field, value]) => manifest[field] !== value) || manifest.schemaVersion !== 1 ||
		manifest.desktopLaunchProtocolVersion !== 1 || manifest.platform !== "win32" || manifest.arch !== arch ||
		manifest.version !== version || manifest.buildId !== buildId || manifest.sourceDirty !== false ||
		manifest.sourceSha !== identity.sourceSha || manifest.sourceSha !== release.sourceSha ||
		(owner.kind === "link" ? identity.buildId !== buildId : identity.sourceDirty) ||
		manifest.nativeAdmission?.schemaVersion !== 1 || manifest.nativeAdmission.hostSha256 !== selector.hostSha256 || !hash(manifest.nativeAdmission.bootstrapSha256) ||
		(receipt.windowsLauncherSha256 && receipt.windowsLauncherSha256 !== manifest.nativeAdmission.bootstrapSha256) ||
		manifest.checksums?.["app.asar"] !== receipt.appAsarSha256 ||
		desktopResourcePathsForPlatform("win32", {
			legacyWindows: true, legacyAdmissionIsolation: manifest.checksums[WINDOWS_ADMISSION_ISOLATION_PATH] === undefined,
		}).some((key) => !hash(manifest.checksums[key])) ||
		release.containerName !== name || archives.length !== 1 || !hash(release.containerSha256) || archives[0].sha256 !== release.containerSha256)
		throw new Error("Mismatched Windows release identity.");
}

// This guard runs before npm ci, so semver (or any other checkout dependency)
// cannot be loaded. Use the desktop release grammar and SemVer precedence.
function versionParts(version) {
	if (typeof version !== "string" || version.length > 96) throw new Error("Invalid Windows desktop version.");
	releaseBuildSettings({}, version, "win32");
	const parts = version.replace("-", ".").split(".");
	if (!parts.slice(0, 3).every((part) => Number.isSafeInteger(Number(part))))
		throw new Error("Invalid Windows desktop version.");
	return parts;
}

function isDowngrade(candidate, installed) {
	const left = versionParts(candidate);
	const right = versionParts(installed);
	for (let i = 0; i < Math.max(left.length, right.length); i++) {
		const a = left[i];
		const b = right[i];
		if (a === b) continue;
		// A release outranks any prerelease; otherwise a shorter prefix is older.
		if (a === undefined || b === undefined) return i === 3 ? b === undefined : a === undefined;
		const numericA = /^\d+$/u.test(a);
		const numericB = /^\d+$/u.test(b);
		if (numericA !== numericB) return numericA;
		return numericA ? BigInt(a) < BigInt(b) : a < b;
	}
	return false;
}

export async function checkWindowsLinkMetadata(checkoutRoot, userHome, expectedPredecessor, builtVersion) {
	const { installation, predecessor } = await readWindowsLinkTarget(userHome, expectedPredecessor);
	if (installation) {
		const { version } = JSON.parse(await readFile(join(checkoutRoot, "package.json"), "utf8"));
		if (isDowngrade(version, installation.version) || (builtVersion !== undefined && isDowngrade(builtVersion, installation.version)))
			throw new Error(`The installed Windows desktop is newer. Use a checkout at ${installation.version} or later before linking. ${windowsRepairGuidance}`);
	}
	return predecessor;
}

/** Refuse standalone mutations that would invalidate the per-user installed pair. */
export async function assertStandaloneBuildIsSafe(checkoutRoot, options = {}) {
	const platform = options.platform ?? process.platform;
	if (!["darwin", "win32"].includes(platform)) return;
	const userHome = options.userHome ?? userInfo().homedir;
	// Propagate the original pin through dependency preparation, build and clean.
	if (platform === "win32" && options.pairedDesktopInstall && options.expectedWindowsLinkPredecessor !== undefined) {
		await checkWindowsLinkMetadata(checkoutRoot, userHome, options.expectedWindowsLinkPredecessor);
		return;
	}
	const receiptPath = options.receiptPath ?? join(
		userHome,
		...(platform === "win32" ? ["AppData", "Local"] : ["Library", "Application Support"]), "Quarterdeck", "installation", "managed-installation.json",
	);
	const installation = await readManagedBuildOwner(receiptPath, platform, userHome);
	if (!installation || options.pairedDesktopInstall) return;
	const { owner } = installation;
	let affectsOwner;
	try {
		const canonicalCheckout = await realpath(checkoutRoot);
		affectsOwner = await canonicalPath(owner.packageRoot) === canonicalCheckout ||
			await canonicalPath(owner.packageSlot) === canonicalCheckout;
		if (!affectsOwner && options.packageSlot) {
			affectsOwner = await canonicalPackageSlot(options.packageSlot) === await canonicalPackageSlot(owner.packageSlot);
		}
	} catch (error) {
		throw new Error(`Cannot resolve managed desktop installation ownership from ${receiptPath}. Resolve its filesystem access before rebuilding.`, { cause: error });
	}
	if (!affectsOwner) return;
	throw new Error(
		`This checkout or npm package slot owns the installed Quarterdeck desktop app. A standalone build or clean would invalidate its CLI/app pair. Quit Quarterdeck and run npm run link in the intended checkout to rebuild and reinstall both parts, or build in an unrelated worktree. Installed owner: ${owner.packageRoot}.`,
	);
}
