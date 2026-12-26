import { execFile } from "node:child_process";
import { cp, lstat, mkdir, readdir, readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { startPackagingTimer } from "./packaging-timing.mjs";

function contained(root, target) {
	const path = relative(root, target);
	return path !== "" && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

/** npm executable aliases are the only allowed links in the fresh dependency tree. */
export async function validateRuntimeDependencyLinks(runtimePath) {
	const modulesPath = join(runtimePath, "node_modules");
	const modulesInfo = await lstat(modulesPath);
	if (!modulesInfo.isDirectory() || modulesInfo.isSymbolicLink())
		throw new Error("Bundled runtime node_modules must be a real directory.");
	const root = await realpath(modulesPath);
	let hasLinks = false;
	async function visit(directory) {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (entry.isSymbolicLink()) {
				hasLinks = true;
				if (basename(directory) !== ".bin" || basename(dirname(directory)) !== "node_modules")
					throw new Error(`Bundle contains a dependency symlink outside an npm .bin directory: ${path}`);
				const targetText = await readlink(path);
				let target;
				try {
					target = await realpath(path);
				} catch {
					throw new Error(`Bundle contains a dangling npm executable link: ${path}`);
				}
				if (isAbsolute(targetText) || !contained(root, target) || !(await lstat(target)).isFile())
					throw new Error(`Bundled npm executable links must be relative and remain inside node_modules: ${path}`);
			} else if (entry.isDirectory()) {
				await visit(path);
			}
		}
	}
	await visit(root);
	return hasLinks;
}

async function containsLinks(path, alreadyValidated) {
	for (const entry of await readdir(path, { withFileTypes: true })) {
		if (entry.name === alreadyValidated) continue;
		if (entry.isSymbolicLink() || (entry.isDirectory() && (await containsLinks(join(path, entry.name))))) return true;
	}
	return false;
}

/** Packager's afterCopy buildPath is Resources/app, before ASAR creation and signing. */
export async function copyRuntimeResource(runtimePath, buildPath) {
	const sourceInfo = await lstat(runtimePath);
	if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink())
		throw new Error("The staged runtime resource must be a real directory.");
	const sourceValidated = startPackagingTimer("Validate staged runtime dependency links");
	const hasDependencyLinks = await validateRuntimeDependencyLinks(runtimePath);
	sourceValidated();
	const destination = join(dirname(buildPath), "runtime");
	const existing = await lstat(destination).catch((error) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (existing) throw new Error("The packaged runtime destination already exists.");
	// Packager's default extraResource copy rewrites relative links to absolute
	// staging paths. Preserve their text so the helper remains self-contained.
	const copied = startPackagingTimer("Copy runtime into Electron package");
	// The normal Windows npm tree is link-free (.bin uses command shims).
	// Keep the portable verbatim copy for any runtime that does contain links.
	const useNativeCopy =
		process.platform === "win32" && !hasDependencyLinks && !(await containsLinks(runtimePath, "node_modules"));
	if (useNativeCopy) {
		// Reserve a new destination before Robocopy, which otherwise merges trees.
		await mkdir(destination);
		await new Promise((resolve, reject) => {
			execFile(
				join(process.env.SystemRoot ?? "C:\\Windows", "System32", "robocopy.exe"),
				[runtimePath, destination, "/E", "/SL", "/SJ", "/MT:8", "/R:0", "/W:0", "/NFL", "/NDL", "/NJH", "/NP"],
				{ encoding: "utf8", windowsHide: true, timeout: 120_000 },
				(error, stdout, stderr) => {
					// Robocopy's only expected result for a fresh tree is 1 (files copied).
					if (error?.code === 1 && !error.killed) resolve();
					else reject(error ?? new Error(`Runtime Robocopy copied no files.\n${stdout}${stderr}`));
				},
			);
		});
	} else {
		await cp(runtimePath, destination, {
			recursive: true,
			dereference: false,
			verbatimSymlinks: true,
			force: false,
			errorOnExist: true,
		});
	}
	copied();
	const destinationValidated = startPackagingTimer("Validate packaged runtime dependency links");
	await validateRuntimeDependencyLinks(destination);
	destinationValidated();
}
