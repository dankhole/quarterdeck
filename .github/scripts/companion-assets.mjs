import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";

export const policyPath = ".github/scripts/companion-release.json";
export const relayAsset = "quarterdeck-relay.json";
export const phoneAsset = "quarterdeck-phone.json";
export const phoneFiles = ["_headers", "index.html", "mobile.css", "mobile.js", "inter-latin-wght-normal.woff2", "inter-OFL.txt"];
// Schema 1 is also consumed by already-installed operator updaters. Changing this set needs a new contract.
const requiredRelay = ["package.json", "package-lock.json", "start.js", "relay.js", "config.js", "install.js", "update.mjs"];
export const fixtureOrigins = { phoneOrigin: "https://phone.invalid", relayOrigin: "https://relay.invalid" };

export function validatePolicy(policy) {
	if (
		policy?.schema !== 1 ||
		typeof policy.hostedPhone !== "boolean" ||
		!Array.isArray(policy.relayFiles) ||
		policy.relayFiles.length !== requiredRelay.length ||
		!requiredRelay.every((name) => policy.relayFiles.includes(name))
	) {
		throw new Error("Invalid companion release capability or flat relay file allowlist.");
	}
	return policy;
}

export function hasLegacyWindowsCompanionChecks(policy, scripts) {
	return policy === null && ["test:companion:relay", "build:companion:hosted"].every(
		(name) => typeof scripts?.[name] === "string" && scripts[name].trim() !== "",
	);
}

/** Read Git blobs, not untracked files, working-tree changes or checkout line endings. */
export function releaseSource(sha, cwd = process.cwd()) {
	if (!/^[a-f0-9]{40}$/u.test(sha)) throw new Error("Expected exact release source SHA.");
	const git = (args) => execFileSync("git", args, { cwd, maxBuffer: 4 * 1024 * 1024 });
	const read = (path) => git(["show", `${sha}:${path}`]);
	// A successful empty ls-tree, unlike a git/checkout failure, identifies a pre-capability tag.
	const policy = git(["ls-tree", "--name-only", sha, "--", policyPath]).length
		? validatePolicy(JSON.parse(read(policyPath)))
		: null;
	const { version, scripts } = JSON.parse(read("package.json"));
	return { policy, read, version, sourceSha: sha, legacyWindowsCompanion: hasLegacyWindowsCompanionChecks(policy, scripts) };
}

export function bundle(identity, files, extra = {}) {
	const { version, sourceSha } = identity;
	if (!/^\d+\.\d+\.\d+(?:-[\da-zA-Z.-]+)?$/u.test(version) || !/^[a-f\d]{40}$/u.test(sourceSha)) {
		throw new Error("Expected release version and immutable SHA.");
	}
	return {
		schema: 1,
		version,
		sourceSha,
		...extra,
		files: Object.fromEntries(
			Object.entries(files)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([name, bytes]) => [name, bytes.toString("base64")]),
		),
	};
}

export function relayBundle(source) {
	return bundle(
		source,
		Object.fromEntries(validatePolicy(source.policy).relayFiles.map((name) => [name, source.read(`relay/${name}`)])),
	);
}

export const serialize = (data) => Buffer.from(`${JSON.stringify(data)}\n`);

export function checkOrigins({ phoneOrigin, relayOrigin }, fixture = false) {
	if (fixture && (phoneOrigin !== fixtureOrigins.phoneOrigin || relayOrigin !== fixtureOrigins.relayOrigin)) {
		throw new Error("CI fixtures use only the two reserved .invalid origins.");
	}
	for (const value of [phoneOrigin, relayOrigin]) {
		const url = typeof value === "string" && URL.canParse(value) && new URL(value);
		if (
			!url ||
			url.protocol !== "https:" ||
			value !== url.origin ||
			!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(url.hostname) ||
			isIP(url.hostname) ||
			(!fixture && /(?:^|\.)(?:invalid|test|example|localhost|local|example\.(?:org|com|net))$/u.test(url.hostname))
		) {
			throw new Error(
				"Configure a canonical dedicated HTTPS phone and relay origin for this channel; placeholders are not releasable.",
			);
		}
	}
	if (phoneOrigin === relayOrigin) throw new Error("Phone and relay must have distinct origins.");
	return { phoneOrigin, relayOrigin };
}

export function phoneBundle(identity, files, origins, fixture = false) {
	checkOrigins(origins, fixture);
	if (
		Object.keys(files).length !== phoneFiles.length ||
		!phoneFiles.every((name) => Object.hasOwn(files, name)) ||
		Object.values(files).some((bytes) => !Buffer.isBuffer(bytes) || !bytes.length)
	) {
		throw new Error("Unexpected or empty hosted-phone assets.");
	}
	const host = new URL(origins.relayOrigin).host;
	const directives = [
		`Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src wss://${host}; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
		"Referrer-Policy: no-referrer",
		"Cache-Control: no-store",
		"X-Content-Type-Options: nosniff",
		"Strict-Transport-Security: max-age=31536000",
	];
	const headers = `/*\n${directives.map((line) => `  ${line}`).join("\n")}\n`;
	if (files._headers.toString().replaceAll("\r\n", "\n") !== headers) {
		throw new Error("Unexpected hosted security headers or relay pin.");
	}
	if (
		!files["mobile.js"].includes(JSON.stringify(origins.relayOrigin)) ||
		!files["index.html"].includes('src="/mobile.js"') ||
		!files["index.html"].includes('href="/mobile.css"')
	) {
		throw new Error("Phone assets do not reference the expected pinned relay and local entry points.");
	}
	return bundle(identity, files, { phoneOrigin: origins.phoneOrigin, relayOrigin: origins.relayOrigin });
}

export async function verifyCompanionAssets(directory, source, expectedOrigins) {
	const path = join(directory, relayAsset);
	if (!(await readFile(path)).equals(serialize(relayBundle(source))))
		throw new Error("Relay bundle differs from the immutable source.");
	if (!source.policy.hostedPhone) return [path];
	const phonePath = join(directory, phoneAsset);
	const bytes = await readFile(phonePath);
	const data = JSON.parse(bytes);
	const origins = expectedOrigins ?? { phoneOrigin: data.phoneOrigin, relayOrigin: data.relayOrigin };
	const files = Object.fromEntries(phoneFiles.map((name) => [name, Buffer.from(data.files[name], "base64")]));
	if (!bytes.equals(serialize(phoneBundle(source, files, origins))))
		throw new Error("Hosted phone identity, configured origins or canonical bytes differ.");
	return [path, phonePath];
}
