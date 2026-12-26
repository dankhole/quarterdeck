import { execFileSync } from "node:child_process";
import { appendFile, lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	checkOrigins,
	phoneAsset,
	phoneBundle,
	phoneFiles,
	relayAsset,
	relayBundle,
	releaseSource,
	serialize,
	verifyCompanionAssets,
} from "./companion-assets.mjs";

/** Only on a clean CI checkout: never overwrite a local operator's existing phone build. */
export async function buildPhoneTwice(root, identity, origins, fixture = false) {
	checkOrigins(origins, fixture);
	const out = join(root, "hosted-companion", "dist");
	await mkdir(join(root, "hosted-companion"), { recursive: true });
	await mkdir(out); // exclusive ownership; EEXIST is intentional
	try {
		let previous;
		for (let run = 0; run < 2; run++) {
			execFileSync(process.execPath, [join(root, "scripts", "build-hosted-companion.mjs")], {
				cwd: root,
				stdio: "inherit",
				timeout: 60_000,
				env: {
					...process.env,
					QUARTERDECK_RELAY_ORIGIN: origins.relayOrigin,
					QUARTERDECK_PHONE_ORIGIN: origins.phoneOrigin,
				},
			});
			const files = {};
			for (const name of await readdir(out)) {
				const path = join(out, name);
				const stat = await lstat(path);
				if (!phoneFiles.includes(name) || !stat.isFile() || stat.size > 2 * 1024 * 1024)
					throw new Error("Unexpected hosted build output.");
				files[name] = await readFile(path);
				await rm(path);
			}
			const bytes = serialize(phoneBundle(identity, files, origins, fixture));
			if (previous && !bytes.equals(previous)) throw new Error("Independent hosted asset builds disagree.");
			previous = bytes;
		}
		return previous;
	} finally {
		await rm(out, { recursive: true, force: true });
	}
}

async function main([command, sha, tag, output]) {
	const root = process.cwd();
	const source = releaseSource(sha, root);
	if (command === "policy") {
		await appendFile(
			process.env.GITHUB_OUTPUT,
			`companion=${Boolean(source.policy)}\nhosted_phone=${source.policy?.hostedPhone ?? false}\nlegacy_windows_companion=${source.legacyWindowsCompanion}\n`,
		);
		return;
	}
	if (!source.policy || execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim() !== sha)
		throw new Error("Expected companion-capable checkout at the selected SHA.");
	if (command !== "release" || !output || tag !== `v${source.version}`)
		throw new Error("Expected immutable product release tag.");
	if (execFileSync("git", ["status", "--porcelain"]).length)
		throw new Error("Companion release assets require a clean checkout.");
	const directory = resolve(output);
	const origins = source.policy.hostedPhone
		? checkOrigins({
				phoneOrigin: process.env.QUARTERDECK_PHONE_ORIGIN,
				relayOrigin: process.env.QUARTERDECK_RELAY_ORIGIN,
			})
		: undefined;
	const phone = origins && (await buildPhoneTwice(root, source, origins));
	await mkdir(directory); // a failed or stale job cannot lend bytes to a new candidate
	await writeFile(join(directory, relayAsset), serialize(relayBundle(source)));
	if (phone) await writeFile(join(directory, phoneAsset), phone);
	await verifyCompanionAssets(directory, source, origins);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
