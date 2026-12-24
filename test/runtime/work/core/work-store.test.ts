import { randomUUID } from "node:crypto";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { workProfileSettingsSchema } from "../../../../src/core/api/work.js";
import { ensurePrivateDirectories } from "../../../../src/core/private-directory.js";
import { WorkStore } from "../../../../src/work/work-store.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function home() {
	const path = await mkdtemp(join(tmpdir(), "qd-work-storage-"));
	cleanups.push(() => rm(path, { recursive: true, force: true }));
	return path;
}

it("requires the shared private-directory protection before writing Work data", async () => {
	const stateHome = await home();
	const runWindowsAclCommand = vi.fn(async (paths: readonly string[]) => {
		expect(paths).toContain(join(stateHome, "work"));
		await expect(access(join(stateHome, "work", "profiles.json"))).rejects.toMatchObject({ code: "ENOENT" });
		return { ok: false as const, failureCode: "TEST_DENIED" };
	});
	const store = new WorkStore(stateHome, (paths) =>
		ensurePrivateDirectories(paths, { platform: "win32", runWindowsAclCommand }),
	);
	await expect(store.updateCatalog(() => {})).rejects.toMatchObject({ code: "PrivateDirectoryAclError" });
	expect(runWindowsAclCommand).toHaveBeenCalledTimes(1);
	await expect(access(join(stateHome, "work", "profiles.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("reads the suggestion queue and item index independently of the bulky files", async () => {
	const store = new WorkStore(await home());
	const profile = workProfileSettingsSchema.parse({ id: randomUUID(), name: "Example", createdAt: 1, updatedAt: 1 });
	await store.updateCatalog((catalog) => {
		catalog.profiles.push(profile);
	});
	await store.update(profile.id, (data) => {
		data.suggestions.push({
			id: randomUUID(),
			profileId: profile.id,
			itemId: null,
			feature: "daily_summary",
			status: "queued",
			trigger: "user",
			basedOnVersion: "",
			agent: { agentId: "claude" },
			createdAt: 1,
			startedAt: null,
			completedAt: null,
			costUsd: null,
			error: null,
			output: null,
			question: null,
		});
	});
	const directory = join(store.root, "profiles", profile.id);
	await writeFile(join(directory, "content.json"), "invalid content");
	await writeFile(join(directory, "suggestions.json"), "invalid heavy suggestion file");
	await expect(store.hasQueuedSuggestions(profile.id)).resolves.toBe(true);
	await expect(store.readIndex(profile.id)).resolves.toMatchObject({ items: { records: [] } });
});
