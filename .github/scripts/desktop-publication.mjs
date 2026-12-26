import { spawnSync } from "node:child_process";
import { appendFile, mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { phoneAsset, relayAsset, releaseSource, verifyCompanionAssets } from "./companion-assets.mjs";
import { artifactNames, checksum, publicDistributionMode, validateRelease } from "./desktop-release-artifacts.mjs";

function identity({ repository, version, sourceSha }) {
	if (
		repository !== "dankhole/quarterdeck" ||
		!/^\d+\.\d+\.\d+(?:-[\da-zA-Z.-]+)?$/u.test(version) ||
		!/^[a-f\d]{40}$/u.test(sourceSha)
	)
		throw new Error("An exact Quarterdeck repository, version, and source SHA are required.");
	return `v${version}`;
}

function gh(args) {
	const result = spawnSync("gh", args, { encoding: "utf8", timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
	if (result.error || result.status !== 0)
		throw new Error("GitHub release operation failed; no missing-release assumption is safe.");
	return result.stdout;
}

export function findRelease(options, execute = gh) {
	const tag = identity(options);
	const pages = JSON.parse(
		execute(["api", `repos/${options.repository}/releases?per_page=100`, "--paginate", "--slurp"]),
	);
	if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page)))
		throw new Error("Invalid GitHub release response.");
	const matches = pages.flat().filter((release) => release.tag_name === tag);
	if (matches.length > 1) throw new Error("Ambiguous GitHub release identity.");
	const release = matches[0] ?? null;
	if (release && (typeof release.draft !== "boolean" || !Number.isSafeInteger(release.id)))
		throw new Error("Invalid GitHub release state.");
	return release;
}

/** These requests deliberately never carry GH_TOKEN or an Authorization header. */
export async function downloadAnonymous(url, path, limit, fetcher = fetch) {
	let current = new URL(url);
	const hosts = new Set(["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"]);
	for (let redirects = 0; redirects <= 5; redirects += 1) {
		if (
			current.protocol !== "https:" ||
			!hosts.has(current.hostname) ||
			current.username ||
			current.password ||
			current.port ||
			current.hash
		)
			throw new Error("Unsafe anonymous release download URL.");
		const response = await fetcher(current, {
			redirect: "manual",
			signal: AbortSignal.timeout(120_000),
			headers: { Accept: "application/octet-stream" },
		});
		if ([301, 302, 303, 307, 308].includes(response.status)) {
			const location = response.headers.get("location");
			await response.body?.cancel();
			if (!location) throw new Error("Release download redirect lacks a location.");
			current = new URL(location, current);
			continue;
		}
		if (!response.ok || !response.body) throw new Error(`Public release download failed (${response.status}).`);
		const declared = response.headers.get("content-length");
		if (declared && (!/^\d+$/u.test(declared) || Number(declared) > limit))
			throw new Error("Public release asset exceeds its size limit.");
		const file = await open(path, "wx", 0o600);
		try {
			let bytes = 0;
			for await (const chunk of response.body) {
				bytes += chunk.length;
				if (bytes > limit) throw new Error("Public release asset exceeds its size limit.");
				await file.write(chunk);
			}
			if (!bytes || (declared && bytes !== Number(declared)))
				throw new Error("Incomplete public release asset download.");
		} finally {
			await file.close();
		}
		return;
	}
	throw new Error("Too many release download redirects.");
}

export async function releaseChecksums(files) {
	return `${(await Promise.all(files.map(async (path) => `${await checksum(path)}  ${basename(path)}`))).join("\n")}\n`;
}

function publicationDistribution(options) {
	if ((Object.hasOwn(options, "desktop") && options.desktop !== true) ||
		(Object.hasOwn(options, "windows") && options.windows !== true))
		throw new Error("Publication requires all macOS and Windows assets; platform opt-outs are removed.");
	const distribution = options.expectedDistribution ?? "signed-notarized";
	if (!["ad-hoc", "signed-notarized"].includes(distribution))
		throw new Error("Choose an explicit public macOS ad-hoc or signed-notarized distribution.");
	publicDistributionMode(distribution);
	return distribution;
}

async function validateAllAssets(options, directory) {
	const files = await validateRelease(directory, options.version, options.sourceSha, options.expectedDistribution);
	files.push(...(await validateRelease(directory, options.version, options.sourceSha, "windows-unsigned")));
	if (options.companionSource) files.push(...await verifyCompanionAssets(directory, options.companionSource));
	return files;
}

export async function verifyPublicRelease(options, directory, download = downloadAnonymous) {
	const tag = identity(options);
	const expectedDistribution = publicationDistribution(options);
	await mkdir(directory, { recursive: true });
	const names = ["darwin", "win32"].flatMap((platform) =>
		["arm64", "x64"].flatMap((arch) => [
			...artifactNames(options.version, arch, platform),
			`artifact-manifest-${platform}-${arch}.json`,
		]),
	);
	if (options.companionSource) names.push(relayAsset);
	if (options.companionSource?.policy.hostedPhone) names.push(phoneAsset);
	for (const name of [...names, "SHA256SUMS"]) {
		const limit = /\.(dmg|zip)$/u.test(name) ? 1024 * 1024 * 1024 : name === relayAsset ? 2 * 1024 * 1024 : name === phoneAsset ? 12 * 1024 * 1024 : 128 * 1024;
		await download(
			`https://github.com/${options.repository}/releases/download/${tag}/${name}`,
			join(directory, name),
			limit,
		);
	}
	const files = await validateAllAssets({ ...options, expectedDistribution }, directory);
	if ((await readFile(join(directory, "SHA256SUMS"), "utf8")) !== (await releaseChecksums(files)))
		throw new Error("Public SHA256SUMS differs from the immutable downloaded release bytes.");
	return files;
}

/** Bind GitHub's asset metadata (the operator updater's trust input) to the complete local byte set. */
export async function verifyUploadedDigests(release, directory) {
	const sums = join(directory, "SHA256SUMS");
	const expected = new Map([["SHA256SUMS", await checksum(sums)]]);
	for (const line of (await readFile(sums, "utf8")).trimEnd().split("\n")) {
		const match = /^([a-f0-9]{64})  ([a-zA-Z0-9._-]+)$/u.exec(line);
		if (!match || expected.has(match[2])) throw new Error("Malformed or duplicate release checksum.");
		expected.set(match[2], match[1]);
	}
	if (!Array.isArray(release?.assets) || release.assets.length !== expected.size) throw new Error("Incomplete or unexpected GitHub release asset set.");
	for (const asset of release.assets) {
		if (!expected.has(asset.name) || asset.state !== "uploaded" || asset.digest !== `sha256:${expected.get(asset.name)}` ||
			asset.size !== (await stat(join(directory, asset.name))).size) throw new Error("Uploaded GitHub release asset digest, size or state differs.");
		expected.delete(asset.name);
	}
}

function requireSameCompanionRelease(release, id, version, draft) {
	if (!Number.isSafeInteger(release?.id) || (id !== undefined && release.id !== id) || release.draft !== draft)
		throw new Error("Companion release identity or draft state changed during publication.");
	if (draft) {
		if (release.immutable !== false) throw new Error("GitHub did not confirm a mutable, unpublished companion draft.");
	} else {
		if (release.immutable !== true) throw new Error("GitHub did not confirm an immutable public companion release; npm publication is blocked.");
		if (release.prerelease !== version.includes("-")) throw new Error("Unexpected public companion release channel.");
	}
}

/** Public releases are immutable. Only an unpublished draft permits upload retries. */
export async function publishRelease(
	options,
	{ execute = gh, inspect = findRelease, verifyPublic = verifyPublicRelease } = {},
) {
	const tag = identity(options);
	options = { ...options, expectedDistribution: publicationDistribution(options) };
	let release = inspect(options, execute);
	let releaseId = release?.id;
	if (options.companionSource && release) requireSameCompanionRelease(release, releaseId, options.version, release.draft);
	if (!release || release.draft) {
		const files = await validateAllAssets(options, options.directory);
		if (options.companionSource?.policy.hostedPhone && await checksum(join(options.directory, phoneAsset)) !== options.expectedPhoneSha256) {
			throw new Error("Phone candidate digest differs from the configured channel build.");
		}
		const sums = join(options.directory, "SHA256SUMS");
		await writeFile(sums, await releaseChecksums(files));
		const assets = [...files, sums];
		const generated = JSON.parse(
			execute([
				"api",
				`repos/${options.repository}/releases/generate-notes`,
				"--method",
				"POST",
				"--raw-field",
				`tag_name=${tag}`,
				"--raw-field",
				`target_commitish=${options.sourceSha}`,
			]),
		);
		if (typeof generated?.body !== "string" || !generated.body.trim())
			throw new Error("GitHub did not return generated release notes.");
		const notes = join(options.directory, "release-notes.md");
		await writeFile(notes, generated.body);
		if (!release) {
			execute([
				"release",
				"create",
				tag,
				"--repo",
				options.repository,
				"--verify-tag",
				"--draft",
				"--title",
				tag,
				"--notes-file",
				notes,
			]);
		}
		// Recheck immediately before a mutation; a concurrent public promotion must
		// never turn --clobber into a public artifact replacement.
		release = inspect(options, execute);
		if (!release?.draft) throw new Error("Release is no longer draft; retry to verify immutable public assets.");
		if (options.companionSource) {
			requireSameCompanionRelease(release, releaseId, options.version, true);
			releaseId = release.id;
		}
		execute(["release", "upload", tag, ...assets, "--repo", options.repository, "--clobber"]);
		release = inspect(options, execute);
		if (!release?.draft) throw new Error("Release changed before promotion; retry without replacing public bytes.");
		if (options.companionSource) {
			requireSameCompanionRelease(release, releaseId, options.version, true);
			await verifyUploadedDigests(release, options.directory);
		}
		execute([
			"release",
			"edit",
			tag,
			"--repo",
			options.repository,
			"--draft=false",
			`--prerelease=${options.version.includes("-")}`,
			"--title",
			tag,
			"--notes-file",
			notes,
		]);
	}
	await verifyPublic(options, options.publicDirectory);
	if (options.companionSource) {
		const published = inspect(options, execute);
		requireSameCompanionRelease(published, releaseId, options.version, false);
		await verifyUploadedDigests(published, options.publicDirectory);
	}
}

async function main() {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			version: { type: "string" },
			sha: { type: "string" },
			repository: { type: "string" },
			dir: { type: "string" },
			"public-dir": { type: "string" },
			// Compatibility assertions for workflows retrying older immutable tags.
			// These never select platforms: both platforms are always required.
			desktop: { type: "boolean" },
			windows: { type: "boolean" },
			distribution: { type: "string", default: "signed-notarized" },
		},
	});
	const options = { version: values.version, sourceSha: values.sha, repository: values.repository };
	identity(options);
	if (positionals[0] === "inspect") {
		const release = findRelease(options);
		const isPublic = release?.draft === false;
		if (release && releaseSource(options.sourceSha).policy) requireSameCompanionRelease(release, release.id, options.version, !isPublic);
		if (!process.env.GITHUB_OUTPUT) throw new Error("GITHUB_OUTPUT is required.");
		await appendFile(process.env.GITHUB_OUTPUT, `public=${isPublic}\n`);
		return;
	}
	if (positionals[0] !== "publish" || !values.dir || !values["public-dir"])
		throw new Error("Pass inspect|publish with exact release identity and publication paths.");
	const source = releaseSource(options.sourceSha);
	if (source.version !== options.version) throw new Error("Product version differs from the immutable release source.");
	await publishRelease({
		...options,
		companionSource: source.policy ? source : undefined,
		expectedPhoneSha256: process.env.EXPECTED_PHONE_SHA256,
		expectedDistribution: values.distribution,
		directory: resolve(values.dir),
		publicDirectory: resolve(values["public-dir"]),
	});
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
