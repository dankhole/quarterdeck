import { lstat, readdir, readFile, realpath, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { ensurePrivateDirectory } from "../../core/private-directory.js";
import { lockedFileSystem } from "../../fs/locked-file-system.js";
import { assertRuntimeWriteAdmission, withRuntimeWriteOperation } from "../../state/runtime-write-admission.js";
import { reviewHead, safeReviewId } from "./review-identity.js";

const metadataSchema = z.object({
	projectPath: z.string().refine(isAbsolute),
	head: z.string().refine((value) => reviewHead(value) === value),
	lastUsedAt: z.number().nonnegative(),
	ready: z.boolean().default(false),
});

export type ReviewMetadata = z.infer<typeof metadataSchema>;

export function missingPath(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function ownedDirectory(path: string, create: boolean): Promise<string> {
	const check = async () => {
		const stats = await lstat(path);
		if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error("Invalid Work review directory.");
	};
	if (create) {
		await withRuntimeWriteOperation([path], async () => {
			await check().catch((error: unknown) => {
				if (!missingPath(error)) throw error;
			});
			assertRuntimeWriteAdmission(path);
			await ensurePrivateDirectory(path);
		});
	}
	await check();
	return realpath(path);
}

export class ReviewWorktreeStore {
	constructor(private readonly stateHome: string) {}

	async folder(profileId: string, create = false): Promise<string> {
		if (!safeReviewId(profileId)) throw new Error("Invalid Work profile ID.");
		return ownedDirectory(join(await this.root(create), profileId), create);
	}

	async prepareCheckout(folder: string, id: string): Promise<void> {
		if (!safeReviewId(id)) throw new Error("Invalid Work review checkout ID.");
		await ownedDirectory(join(folder, id), true);
	}

	async profileIds(): Promise<string[]> {
		const entries = await readdir(await this.root(false), { withFileTypes: true });
		return entries
			.filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && safeReviewId(entry.name))
			.map((entry) => entry.name);
	}

	async read(folder: string, id: string): Promise<ReviewMetadata | null> {
		try {
			const path = this.metadataPath(folder, id);
			const stats = await lstat(path);
			if (!stats.isFile() || stats.size > 8192) throw new Error("Invalid review checkout metadata.");
			return metadataSchema.parse(JSON.parse(await readFile(path, "utf8")));
		} catch (error) {
			if (missingPath(error)) return null;
			throw error;
		}
	}

	async entries(folder: string): Promise<{ id: string; metadata: ReviewMetadata | null }[]> {
		const names = await readdir(folder);
		const ids = names
			.filter((name) => name.endsWith(".json"))
			.map((name) => name.slice(0, -5))
			.filter(safeReviewId);
		// A corrupt record still counts against the cap. Do not guess its repository or remove its path.
		return Promise.all(ids.map(async (id) => ({ id, metadata: await this.read(folder, id).catch(() => null) })));
	}

	async save(folder: string, id: string, metadata: ReviewMetadata): Promise<void> {
		const path = this.metadataPath(folder, id);
		await lockedFileSystem.withLock({ path, serializeInProcess: true }, async () => {
			await this.read(folder, id); // Reject a replaced or linked record before reading/writing it as JSON.
			await lockedFileSystem.writeJsonFileAtomic(path, metadata, { lock: null, mode: 0o600, compact: true });
		});
	}

	async delete(folder: string, id: string): Promise<void> {
		const path = this.metadataPath(folder, id);
		await lockedFileSystem.withLock({ path, serializeInProcess: true }, async () => {
			assertRuntimeWriteAdmission(path);
			await rm(path, { force: true });
		});
	}

	private async root(create: boolean): Promise<string> {
		// State home is owned by the runtime; refuse to follow links below that boundary.
		const work = await ownedDirectory(join(this.stateHome, "work"), create);
		return ownedDirectory(join(work, "review-worktrees"), create);
	}

	private metadataPath(folder: string, id: string): string {
		if (!safeReviewId(id)) throw new Error("Invalid Work review checkout ID.");
		return join(folder, `${id}.json`);
	}
}
