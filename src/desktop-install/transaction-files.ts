import { randomUUID } from "node:crypto";
import { copyFile, lstat, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isNodeError } from "../fs/node-error.js";

export async function desktopPathExists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if (isNodeError(error, "ENOENT")) return false;
		throw error;
	}
}

export async function syncDesktopDirectory(path: string): Promise<void> {
	// Windows does not expose directory fsync through Node. File contents are
	// flushed before atomic publication; recovery validates both trees and receipts.
	if (process.platform === "win32") return;
	const file = await open(path, "r");
	try {
		await file.sync();
	} finally {
		await file.close();
	}
}

export async function writeDesktopJson(
	path: string,
	value: unknown,
	temporaryDirectory = dirname(path),
): Promise<void> {
	const temporary = join(temporaryDirectory, `.json-${randomUUID()}`);
	const file = await open(temporary, "wx", 0o600);
	try {
		try {
			await file.writeFile(`${JSON.stringify(value, null, "\t")}\n`);
			await file.sync();
		} finally {
			await file.close();
		}
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => {});
		throw error;
	}
	await syncDesktopDirectory(dirname(path));
	if (temporaryDirectory !== dirname(path)) await syncDesktopDirectory(temporaryDirectory);
}

export async function copyDesktopFileAtomic(source: string, destination: string): Promise<void> {
	const temporary = join(dirname(destination), `.copy-${randomUUID()}`);
	try {
		await copyFile(source, temporary);
		const file = await open(temporary, "r+");
		try {
			await file.sync();
		} finally {
			await file.close();
		}
		await rename(temporary, destination);
		await syncDesktopDirectory(dirname(destination));
	} finally {
		await rm(temporary, { force: true });
	}
}
