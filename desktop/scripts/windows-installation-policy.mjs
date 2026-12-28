import { releaseBuildSettings } from "./release-policy.mjs";

// Imported directly before npm ci and bundled into the installer. Keep I/O,
// schema validation and decisions about recovery or deletion in each caller.
const gibibyte = 1024 ** 3;
export const windowsDispatcherNames = Object.freeze(["Quarterdeck.exe", "Quarterdeck-watch.exe"]);
export const windowsInstallationLimits = Object.freeze({
	metadataBytes: 128 * 1024,
	dispatcherBytes: 32 * 1024 * 1024,
	payloadBytes: 3 * gibibyte,
	// Payload children plus backup.app/versions/<id>/app and the stable dispatcher pair.
	inventoryEntries: 60_000 + 4 + windowsDispatcherNames.length,
	pathLength: 32_000,
	retiredBuilds: 8,
	retainedBytes: 6 * gibibyte,
});

// Neither check credits potential collection. Only link preflight needs to
// budget the entire expanded candidate in addition to the post-stage reserve.
export function hasWindowsStorageReserve({ bsize, bavail }, phase) {
	const stagingBytes = phase === "staged" ? 0 : windowsInstallationLimits.payloadBytes;
	return bsize > 0n && bsize * bavail >= BigInt(gibibyte + stagingBytes);
}

const deviceName = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;
export function safeWindowsDirectoryEntries(entries) {
	const seen = new Set();
	for (const entry of entries) {
		// Dirents can expose reparse points that lstat reports as ordinary files.
		if (!entry.isDirectory() && !entry.isFile()) return false;
		const { name } = entry;
		const key = name.normalize("NFC").toUpperCase();
		if (/[<>:"\\/|?*\p{Cc}]|[ .]$/u.test(name) || deviceName.test(name) || seen.has(key)) return false;
		seen.add(key);
	}
	return true;
}

// The native dispatcher accepts precisely these keys in this order with tabs
// and a final LF. Reconstruct, never stringify an untrusted object as-is.
export function windowsSelectorBytes({ schemaVersion, installId, receiptSha256, dispatcherSha256, hostSha256 }) {
	const selector = { schemaVersion, installId, receiptSha256, dispatcherSha256, hostSha256 };
	return Buffer.from(`${JSON.stringify(selector, null, "\t")}\n`);
}

export function windowsDispatcherCapabilities(bytes) {
	return {
		supportsSelector: bytes.includes("Quarterdeck-Windows-Selector-v3"),
		forwardsSelector: bytes.includes("Quarterdeck-Windows-Forward-Selector-SHA256-v1"),
	};
}

export function windowsVersionParts(version) {
	if (typeof version !== "string" || version.length > 96) throw new Error("Invalid Windows desktop version.");
	releaseBuildSettings({}, version, "win32");
	const parts = version.replace("-", ".").split(".");
	if (!parts.slice(0, 3).every((part) => Number.isSafeInteger(Number(part))))
		throw new Error("Invalid Windows desktop version.");
	return parts;
}

// Core numbers must fit npm's supported range. Numeric prerelease identifiers
// can be longer; compare them exactly rather than rounding through Number.
export function isWindowsDowngrade(candidate, installed) {
	const left = windowsVersionParts(candidate);
	const right = windowsVersionParts(installed);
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
