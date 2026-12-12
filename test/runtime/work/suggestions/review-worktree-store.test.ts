import { chmod, lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { installRuntimeWriteAdmission } from "../../../../src/state/runtime-write-admission.js";
import { ReviewWorktreeStore } from "../../../../src/work/suggestions/review-worktree-store.js";

it("admits private directories and atomic metadata writes/deletes only while runtime ownership is current", async () => {
	const home = await realpath(await mkdtemp(join(tmpdir(), "review-storage-fixture-")));
	let current = false;
	const uninstall = installRuntimeWriteAdmission({ canonicalStateHome: home, isCurrent: () => current });
	try {
		const store = new ReviewWorktreeStore(home);
		await expect(store.folder("profile-1", true)).rejects.toMatchObject({ code: "RuntimeWriteAdmissionDenied" });
		await expect(lstat(join(home, "work"))).rejects.toMatchObject({ code: "ENOENT" });
		current = true;
		const folder = await store.folder("profile-1", true);
		if (process.platform !== "win32") await chmod(folder, 0o755); // Repair a permissive directory left by an earlier build.
		await store.folder("profile-1", true);
		await store.prepareCheckout(folder, "item-1");
		const metadata = { projectPath: home, head: "a".repeat(40), ready: false, lastUsedAt: 1 };
		const file = join(folder, "item-1.json");
		await store.save(folder, "item-1", metadata);
		if (process.platform !== "win32") {
			expect((await lstat(folder)).mode & 0o777).toBe(0o700);
			expect((await lstat(join(folder, "item-1"))).mode & 0o777).toBe(0o700);
			expect((await lstat(file)).mode & 0o777).toBe(0o600);
		}
		current = false;
		await expect(store.prepareCheckout(folder, "item-2")).rejects.toMatchObject({
			code: "RuntimeWriteAdmissionDenied",
		});
		await expect(store.save(folder, "item-1", { ...metadata, ready: true })).rejects.toMatchObject({
			code: "RuntimeWriteAdmissionDenied",
		});
		await expect(store.delete(folder, "item-1")).rejects.toMatchObject({ code: "RuntimeWriteAdmissionDenied" });
		expect(JSON.parse(await readFile(file, "utf8"))).toEqual(metadata);
		current = true;
		await store.delete(folder, "item-1");
		await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		uninstall();
		await rm(home, { recursive: true, force: true });
	}
});
