import { realpathSync, statSync } from "node:fs";
import { posix, win32 } from "node:path";
import { areFileSystemPathsEqual, isFileSystemPathWithin } from "../../src/core/path-comparison.js";
import { desktopAppLayout } from "./app-layout.js";

/** Windows environment names are case-insensitive; emit a single PATH key for child_process. */
export function desktopEnvironmentPath(environment: Readonly<NodeJS.ProcessEnv>, platform: NodeJS.Platform): string {
	const key =
		platform === "win32"
			? Object.keys(environment)
					.sort()
					.find((name) => name.toUpperCase() === "PATH")
			: "PATH";
	return (key ? environment[key] : undefined) ?? "";
}

function windowsGenerationRoot(nodePath: string): string | undefined {
	const suffix = "\\host\\resources\\runtime\\bin\\node.exe";
	const normalized = win32.normalize(nodePath);
	if (!normalized.toLowerCase().endsWith(suffix)) return;
	const layout = desktopAppLayout(normalized.slice(0, -suffix.length), "win32");
	if (!layout.installId) return;
	// Never let a redirected bin or node.exe select a different generation.
	if (
		process.platform === "win32" &&
		(!areFileSystemPathsEqual(realpathSync.native(normalized), normalized) || !statSync(normalized).isFile())
	)
		throw new Error("The bundled Node executable does not match its Windows installation.");
	return layout.appPath;
}

export function withDesktopPath(
	environment: Readonly<NodeJS.ProcessEnv>,
	nodePath: string,
	directories: readonly string[],
	platform: NodeJS.Platform,
	fallbackDirectories: readonly string[] = [],
): NodeJS.ProcessEnv {
	const paths = platform === "win32" ? win32 : posix;
	const absolute = (path: string): boolean =>
		platform === "win32"
			? /^[A-Za-z]:[\\/]/u.test(path) || /^[\\/]{2}[^\\/.?:]+[\\/][^\\/:]+(?:[\\/]|$)/u.test(path)
			: paths.isAbsolute(path);
	if (!absolute(nodePath) || /[\0\r\n]/u.test(nodePath) || (platform === "win32" && nodePath.includes(";")))
		throw new Error("The bundled Node executable must have a valid absolute path.");
	const entries = [
		paths.dirname(nodePath),
		...directories,
		...desktopEnvironmentPath(environment, platform).split(paths.delimiter),
		...fallbackDirectories,
	];
	// A task from an older generation can launch the CLI with its bundled Node still on PATH.
	// Keep only our pinned bin from the managed payloads, including after applying saved directories.
	const root = platform === "win32" ? windowsGenerationRoot(nodePath) : undefined;
	const seen = new Set<string>();
	const valid: string[] = [];
	for (const [index, entry] of entries.entries()) {
		if (!absolute(entry) || /[\0\r\n]/u.test(entry) || (platform === "win32" && entry.includes(";"))) continue;
		let normalized = paths.normalize(entry);
		if (index !== 0 && root) {
			if (isFileSystemPathWithin(root, normalized, platform)) continue;
			if (process.platform === "win32") {
				try {
					// Resolve junctions and short names, then publish the checked path, not a moving alias.
					normalized = realpathSync.native(normalized);
				} catch {
					continue; // An unavailable directory cannot be verified as external.
				}
				if (normalized.includes(paths.delimiter) || isFileSystemPathWithin(root, normalized, platform)) continue;
			}
		}
		const key = platform === "win32" ? normalized.toLowerCase() : normalized;
		if (seen.has(key)) continue;
		seen.add(key);
		valid.push(normalized);
	}
	const result = { ...environment };
	if (platform === "win32") {
		for (const key of Object.keys(result)) if (key.toUpperCase() === "PATH") delete result[key];
	}
	result.PATH = valid.join(paths.delimiter);
	return result;
}
