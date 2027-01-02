import type { Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";

import { areFileSystemPathsEqual } from "../core/path-comparison";

export function fileIdentity(stat: Stats): string {
	return `${stat.dev}:${stat.ino}`;
}

/** Accept a directory only at its reported path, without following a link in that path. */
export async function getPhysicalDirectoryStat(path: string): Promise<Stats | null> {
	const stat = await lstat(path);
	return stat.isDirectory() && areFileSystemPathsEqual(path, await realpath(path)) ? stat : null;
}
