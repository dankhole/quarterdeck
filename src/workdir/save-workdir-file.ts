import { areFileSystemPathsEqual, type RuntimeFileSaveResponse } from "../core";
import { lockedFileSystem } from "../fs";
import {
	createWorkdirFileContentHash,
	detectWorkdirFileLanguage,
	MAX_WORKDIR_FILE_EDIT_SIZE,
	MAX_WORKDIR_FILE_READ_SIZE,
	openWorkdirFile,
	readWorkdirFileHandle,
	resolveWorkdirFilePath,
	WORKDIR_FILE_TOO_LARGE_TO_EDIT_MESSAGE,
	workdirTextBlockedReason,
} from "./read-workdir-file";
import { invalidateWorkdirFileListCache } from "./search-workdir-files";
import { assertMutableWorkdirPath, normalizeWorkdirRelativePath } from "./workdir-path-policy";

export class WorkdirFileConflictError extends Error {
	constructor() {
		super("File changed on disk. Reload before saving.");
		this.name = "WorkdirFileConflictError";
	}
}

export async function saveWorkdirFile(
	worktreePath: string,
	relativePath: string,
	content: string,
	expectedContentHash: string,
): Promise<RuntimeFileSaveResponse> {
	const normalizedPath = normalizeWorkdirRelativePath(relativePath);
	assertMutableWorkdirPath(normalizedPath);
	const absolutePath = await resolveWorkdirFilePath(worktreePath, normalizedPath);
	return await lockedFileSystem.withLock({ path: absolutePath, type: "file" }, async () => {
		const openedFile = await openWorkdirFile(worktreePath, normalizedPath);
		if (!areFileSystemPathsEqual(openedFile.absolutePath, absolutePath)) {
			await openedFile.fileHandle.close();
			throw new Error("File path changed while opening.");
		}
		let currentBuffer: Buffer;
		try {
			if (openedFile.fileStat.size > MAX_WORKDIR_FILE_READ_SIZE) {
				throw new Error(`File exceeds the ${MAX_WORKDIR_FILE_READ_SIZE} byte read limit.`);
			}
			if (openedFile.fileStat.size > MAX_WORKDIR_FILE_EDIT_SIZE) {
				throw new Error(WORKDIR_FILE_TOO_LARGE_TO_EDIT_MESSAGE);
			}
			currentBuffer = await readWorkdirFileHandle(openedFile.fileHandle, MAX_WORKDIR_FILE_EDIT_SIZE);
		} finally {
			await openedFile.fileHandle.close();
		}
		const blockedReason = workdirTextBlockedReason(currentBuffer);
		if (blockedReason) throw new Error(blockedReason);
		if (createWorkdirFileContentHash(currentBuffer) !== expectedContentHash) {
			throw new WorkdirFileConflictError();
		}

		const nextBuffer = Buffer.from(content, "utf8");
		if (nextBuffer.length > MAX_WORKDIR_FILE_EDIT_SIZE) {
			throw new Error(WORKDIR_FILE_TOO_LARGE_TO_EDIT_MESSAGE);
		}

		// Buffer.from replaces unpaired UTF-16 surrogates. Never acknowledge a different string.
		if (content.includes("\0") || nextBuffer.toString("utf8") !== content) {
			throw new Error("Only valid UTF-8 text without NUL bytes can be saved.");
		}

		await lockedFileSystem.writeTextFileAtomic(absolutePath, content, {
			lock: null,
			mode: openedFile.fileStat.mode & 0o7777,
		});
		if (normalizedPath.split("/").at(-1) === ".gitignore") invalidateWorkdirFileListCache(worktreePath);
		return {
			content,
			language: detectWorkdirFileLanguage(normalizedPath),
			binary: false,
			size: nextBuffer.length,
			truncated: false,
			contentHash: createWorkdirFileContentHash(nextBuffer),
			editable: true,
		};
	});
}
