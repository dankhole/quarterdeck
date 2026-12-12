import { statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { isBinaryAvailableOnPath, resolveWindowsBinaryPath } from "../../core/command-discovery.js";

export interface HeadlessBinary {
	path: string;
	identity: string;
}

export type LocateHeadlessBinary = () => HeadlessBinary | null;

/** Resolve the same executable for probing and launch; never search the child cwd. */
export function locateHeadlessBinary(name: string, env: NodeJS.ProcessEnv): HeadlessBinary | null {
	const binary =
		process.platform === "win32"
			? resolveWindowsBinaryPath(name, env)?.path
			: env.PATH?.split(delimiter)
					.filter(isAbsolute)
					.map((folder) => join(folder, name))
					.find((candidate) => isBinaryAvailableOnPath(candidate, { env }));
	if (!binary) return null;
	try {
		const stat = statSync(binary);
		return stat.isFile()
			? { path: binary, identity: `${binary}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}` }
			: null;
	} catch {
		return null;
	}
}
