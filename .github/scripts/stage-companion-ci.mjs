import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, copyFile, mkdtemp, readdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { stageRelayRelease } from "../../relay/update.mjs";
import { relayAsset, relayBundle, releaseSource, serialize } from "./companion-assets.mjs";

/** Consume the actual release format through the operator's updater, without using the network. */
export async function stageForCi(source, root = process.cwd(), temp = tmpdir()) {
	const rel = relative(await realpath(root), await realpath(temp));
	if (!(isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)))
		throw new Error("Standalone relay CI must run outside the checkout.");
	const stageDir = await realpath(await mkdtemp(join(temp, "quarterdeck relay CI ")));
	const bytes = serialize(relayBundle(source));
	const tag = `v${source.version}`;
	const api = "https://api.github.com/repos/dankhole/quarterdeck/releases";
	const url = `https://github.com/dankhole/quarterdeck/releases/download/${tag}/${relayAsset}`;
	const metadata = {
		tag_name: tag,
		draft: false,
		immutable: true,
		prerelease: tag.includes("-"),
		published_at: "2026-01-01T00:00:00Z",
		assets: [
			{
				name: relayAsset,
				state: "uploaded",
				size: bytes.length,
				digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
				browser_download_url: url,
			},
		],
	};
	const result = await stageRelayRelease({
		version: tag,
		stageDir,
		fetchImpl: async (request) => {
			if (request === `${api}/tags/${tag}`) return Response.json(metadata);
			if (request === url) return new Response(bytes);
			throw new Error("Unexpected staging request; no network is permitted.");
		},
	});
	if (result.sourceSha !== source.sourceSha) throw new Error("Staged source identity mismatch.");
	// Tests are CI-only overlays; they never enter the versioned operator payload.
	const relay = join(root, "relay");
	const tests = (await readdir(relay)).filter((name) => /^[a-z][a-z0-9-]*\.test\.m?js$/u.test(name));
	for (const required of ["relay.test.js", "start.test.js", "update.test.mjs"]) {
		if (!tests.includes(required)) throw new Error(`Missing standalone ${required} suite.`);
	}
	for (const name of tests) await copyFile(join(relay, name), join(result.directory, name));
	return result.directory;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	const directory = await stageForCi(releaseSource(sha), process.cwd(), process.env.RUNNER_TEMP);
	await appendFile(process.env.GITHUB_OUTPUT, `directory=${directory}\n`);
}
