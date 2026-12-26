import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { release } from "node:os";
import { dirname, join } from "node:path";

// Only admit an enumerable tracked tree with known generated outputs and local metadata.
// Unknown ignored files (e.g. Vite .env files or a local npmrc) may affect a build.
const ignoredOutputs = new Set([
	".agent-lab-results/", ".cache/", ".husky/_/", "coverage/", "dist/", "node_modules/", "playwright-report/", "test-results/",
	"desktop/.cache/", "desktop/.stage/", "desktop/dist/", "desktop/node_modules/", "desktop/out/",
	"docs/mobile-companion.local.json", // Only read by start-companion-test.ps1, not the desktop build.
	"docs/qDeck.yaml", "hosted-companion/dist/", "relay/node_modules/", "web-ui/dist/", "web-ui/node_modules/",
]);

function isKnownIgnoredOutput(path) {
	// Top-level local Markdown notes are not inputs to the desktop build.
	return ignoredOutputs.has(path) || /^docs\/[^/]+\.local\.md$/u.test(path);
}
const buildOverride = /^(?:VITE_|QUARTERDECK_DESKTOP_|ELECTRON_|GIT_(?:DIR|INDEX_FILE|WORK_TREE)$|NODE_(?:OPTIONS|PATH|ENV)$|TS_NODE_|TSX_|ESBUILD_BINARY_PATH$|NPM_CONFIG_(?:BIN_LINKS|IGNORE_SCRIPTS|SCRIPT_SHELL|ARCH|OS|PLATFORM|OMIT|INCLUDE|WORKSPACE|WORKSPACES|GLOBAL_STYLE|INSTALL_STRATEGY|NODE_OPTIONS)$)/iu;
const digestFormat = /^[a-f0-9]{64}$/u;
const cacheName = "linked-desktop.json";

function git(root, args) {
	const result = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, windowsHide: true });
	if (result.status !== 0) throw new Error("Linked build inputs could not be read from Git.");
	return result.stdout;
}

async function fileIdentity(path) {
	const info = await lstat(path);
	if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error("Not a bounded build input file.");
	const bytes = await readFile(path);
	const after = await lstat(path);
	if (bytes.length !== info.size || after.ino !== info.ino || after.ctimeMs !== info.ctimeMs || after.size !== info.size)
		throw new Error("Build input changed while reading.");
	return [info.mode & 0o111, createHash("sha256").update(bytes).digest("hex")];
}

async function hashFiles(root, files, seed) {
	const hash = createHash("sha256").update(JSON.stringify(seed));
	for (let offset = 0; offset < files.length; offset += 16) {
		const batch = files.slice(offset, offset + 16);
		const identities = await Promise.all(batch.map((file) => fileIdentity(join(root, file))));
		for (const [index, name] of batch.entries()) hash.update(JSON.stringify([name, identities[index]]));
	}
	return hash.digest("hex");
}

async function npmConfigIdentity(path) {
	if (!path) return null;
	try {
		const info = await lstat(path, { bigint: true });
		if (!info.isFile()) throw new Error("Custom npm settings are not a regular file.");
		// Observe when npm settings change without reading or recording credentials.
		return [path, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String);
	} catch (error) {
		if (error.code === "ENOENT") return [path];
		throw error;
	}
}

export async function captureLinkedBuildInputs(root, env = process.env) {
	try {
		if (Object.keys(env).some((key) => env[key] !== undefined && buildOverride.test(key))) return null;
		const head = git(root, ["rev-parse", "HEAD"]).trim();
		if (!/^[a-f0-9]{40}$/u.test(head)) return null;
		const status = git(root, ["status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=all", "--ignore-submodules=none"]);
		const changes = status.split("\0").filter(Boolean);
		let sourceDirty = false;
		for (const change of changes) {
			if (change.startsWith("!! ") && isKnownIgnoredOutput(change.slice(3))) continue;
			// An in-place tracked edit is fully observed by the file hashes below.
			// Deletions, renames, new files, conflicts, and unknown ignored inputs are not.
			if (!/^(?: M|M |MM) /u.test(change)) return null;
			sourceDirty = true;
		}
		const files = [];
		for (const entry of git(root, ["ls-files", "-v", "--stage", "-z"]).split("\0").filter(Boolean)) {
			// Exclude sparse/assume-unchanged entries, submodules and symlinks.
			const match = /^H 100(?:644|755) [a-f0-9]{40} 0\t([^\uFFFD]+)$/u.exec(entry);
			if (!match) return null;
			files.push(match[1]);
		}
		if (!files.length) return null;
		const path = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
		const npmConfigs = await Promise.all([env.npm_config_userconfig, env.npm_config_globalconfig].map(npmConfigIdentity));
		const inputs = await hashFiles(root, files, [
			head, sourceDirty, process.platform, process.arch, release(), process.execPath, process.version, env.npm_execpath,
			env.npm_config_user_agent, path ? env[path] : undefined, npmConfigs,
		]);
		return { sourceSha: head, sourceDirty, inputs };
	} catch {
		return null;
	}
}

async function builtOutputIdentity(root, prefix, platform) {
	const dist = join(root, "dist");
	const files = [];
	async function visit(path = "") {
		const directory = join(dist, path);
		if (!(await lstat(directory)).isDirectory()) throw new Error("Build output is not a real directory.");
		const entries = await readdir(directory, { withFileTypes: true });
		for (const entry of entries) {
			const relative = join(path, entry.name);
			if (entry.isDirectory()) await visit(relative);
			else files.push(relative); // fileIdentity refuses links and special entries
		}
	}
	await visit();
	if (!files.includes("cli.js")) throw new Error("Linked CLI is missing.");
	const shims = [];
	if (platform === "win32") {
		for (const name of ["quarterdeck", "quarterdeck.cmd", "quarterdeck.ps1"]) shims.push(await fileIdentity(join(prefix, name)));
	} else if ((await realpath(join(prefix, "bin", "quarterdeck"))) !== (await realpath(join(dist, "cli.js")))) {
		throw new Error("The global executable does not point to this checkout.");
	}
	return hashFiles(dist, files.sort(), shims);
}

export async function readLinkedBuildMemo(root) {
	try {
		const directory = await cacheDirectory(root);
		const path = join(directory, cacheName);
		const info = await lstat(path);
		if (!info.isFile() || info.size > 2 * 1024) return null;
		const memo = JSON.parse(await readFile(path, "utf8"));
		return memo?.schemaVersion === 1 && typeof memo.inputs === "string" && typeof memo.outputs === "string" &&
			digestFormat.test(memo.inputs) && digestFormat.test(memo.outputs) ? memo : null;
	} catch {
		return null;
	}
}

async function cacheDirectory(root, create = false) {
	const directory = join(root, ".cache");
	if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
	if (!(await lstat(directory)).isDirectory()) throw new Error("Link cache is not a real directory.");
	return directory;
}

export async function linkedBuildOutputsMatch(root, prefix, platform, memo) {
	try {
		return memo.outputs === await builtOutputIdentity(root, prefix, platform);
	} catch {
		return false;
	}
}

export async function rememberLinkedBuild(root, prefix, platform, inputs, buildId) {
	try {
		const outputs = await builtOutputIdentity(root, prefix, platform);
		const directory = await cacheDirectory(root, true);
		const temporary = join(directory, `.linked-desktop-${randomUUID()}.tmp`);
		try {
			await writeFile(temporary, JSON.stringify({ schemaVersion: 1, inputs, outputs, buildId }), { flag: "wx", mode: 0o600 });
			await rename(temporary, join(directory, cacheName));
		} finally {
			await rm(temporary, { force: true });
		}
	} catch {
		// An unavailable cache must not change the result of a verified install.
	}
}
