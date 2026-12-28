import { randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktopAppTreeSha256, desktopFileSha256, readDesktopJson } from "../../../src/desktop-install/files.js";
import { createInPlaceTransactions } from "../../../src/desktop-install/in-place-transaction.js";
import { type InPlaceJournal, readJournal } from "../../../src/desktop-install/installation-journal.js";
import { prepareDesktopInstallation } from "../../../src/desktop-install/prepare.js";
import * as privateStorage from "../../../src/desktop-install/private-directory.js";
import {
	type ManagedDesktopInstallationReceipt,
	managedDesktopInstallationReceiptFilename,
} from "../../../src/desktop-install/receipt.js";
import { desktopPathExists, writeDesktopJson } from "../../../src/desktop-install/transaction-files.js";
import type { DesktopInstallationContext } from "../../../src/desktop-install/types.js";
import { createDesktopAppFixture, createInstallerDependencies } from "./fixture.js";

let home: string;
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "qd-in-place-"));
	// Skip the PowerShell ACL probe for these synthetic stages, not journal, helper or tree verification.
	if (process.platform === "win32") vi.spyOn(privateStorage, "assertDesktopPrivateDirectory").mockResolvedValue();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await rm(home, { recursive: true, force: true });
});

async function allocate(appPath: string) {
	const id = randomUUID();
	const stage = join(dirname(appPath), `.Quarterdeck-install-${id}`);
	await mkdir(stage, { recursive: true, mode: 0o700 });
	return { id, stage, directory: await lstat(stage, { bigint: true }) };
}

async function release(version: string) {
	const fixture = await createDesktopAppFixture(home, { version, signed: true });
	const { dependencies } = await createInstallerDependencies(home, fixture);
	const { managedRoot: root, appPath, owner } = dependencies;
	await mkdir(root, { recursive: true, mode: 0o700 });
	const ctx: DesktopInstallationContext = {
		root,
		appPath,
		receiptPath: join(root, managedDesktopInstallationReceiptFilename),
		journalPath: join(root, "transaction.json"),
		dependencies,
	};
	const allocation = await allocate(appPath);
	const prepared = await prepareDesktopInstallation(
		allocation.stage,
		appPath,
		owner,
		{ version },
		"arm64",
		dependencies,
	);
	return { ctx, allocation, prepared };
}

async function installed() {
	const { ctx, allocation, prepared } = await release("1.0.0");
	const { receipt } = prepared;
	const result = await createInPlaceTransactions(ctx).install(allocation, prepared, null, false, {
		version: receipt.version,
	});
	expect(result.cleanupPending).toBe(false);
	return { ctx, receipt };
}

async function pending(ctx: DesktopInstallationContext) {
	const journal = await readJournal(ctx);
	if (journal?.schemaVersion !== 1) throw new Error("Expected a retained in-place journal");
	return journal;
}

async function expectPair(ctx: DesktopInstallationContext, receipt: ManagedDesktopInstallationReceipt) {
	expect(await readDesktopJson(ctx.receiptPath)).toEqual(receipt);
	expect(await desktopAppTreeSha256(ctx.appPath, "darwin")).toBe(receipt.appTreeSha256);
	expect(await desktopFileSha256(join(ctx.root, "release-manifest.json"))).toBe(receipt.release?.manifestSha256);
}

async function expectClean(ctx: DesktopInstallationContext, stage: string) {
	expect(await desktopPathExists(ctx.journalPath)).toBe(false);
	expect(await desktopPathExists(stage)).toBe(false);
}

async function relink({ owner }: ManagedDesktopInstallationReceipt) {
	const identity = { ...owner.identity, buildId: randomUUID() };
	await writeDesktopJson(join(owner.packageRoot, "dist/build-manifest.json"), identity);
	return { ...owner, identity };
}

// Seed the durable rename boundary directly: throwing from install would run live rollback.
async function interruptedInstall(
	old: ManagedDesktopInstallationReceipt | null,
	phase: "backed_up" | "promoted" | "metadata_written",
) {
	const { ctx, allocation, prepared } = await release("1.0.1");
	const { id, stage } = allocation;
	const next = prepared.receipt;
	await writeDesktopJson(ctx.journalPath, {
		schemaVersion: 1,
		id,
		stage,
		oldReceipt: old,
		newReceipt: next,
	} satisfies InPlaceJournal);
	const manifest = join(ctx.root, "release-manifest.json");
	if (old) {
		await copyFile(manifest, join(stage, "previous-release-manifest.json"));
		await rename(ctx.appPath, join(stage, "backup.app"));
	}
	if (phase !== "backed_up") await rename(prepared.stagedApp, ctx.appPath);
	if (phase === "metadata_written") await copyFile(join(stage, "release-manifest.json"), manifest);
	return { ctx, stage, next, manifest };
}

async function interruptedRemoval(ctx: DesktopInstallationContext, receipt: ManagedDesktopInstallationReceipt) {
	const allocation = await allocate(ctx.appPath);
	ctx.dependencies.checkpoint = async (phase) => {
		if (phase === "cleanup_authorized") throw new Error("interrupted during removal");
	};
	expect(await createInPlaceTransactions(ctx).uninstall(allocation, receipt)).toMatchObject({
		removed: true,
		cleanupPending: true,
	});
	const journal = await pending(ctx);
	expect(journal.cleanupBackup?.inventorySha256).toHaveLength(64);
	delete ctx.dependencies.checkpoint;
	return journal;
}

describe("in-place transactions with synthetic darwin releases", () => {
	it("rejects a changed staged app before moving the installed pair", async () => {
		const { receipt: old } = await installed();
		const { ctx, allocation, prepared } = await release("1.0.1");
		await writeFile(join(prepared.stagedApp, "Contents/Resources/app.asar"), "changed while awaiting admission");
		await expect(
			createInPlaceTransactions(ctx).install(allocation, prepared, old, true, { version: prepared.receipt.version }),
		).rejects.toMatchObject({ code: "installation_changed" });
		await expectPair(ctx, old);
		expect(await desktopPathExists(ctx.journalPath)).toBe(false);
	});

	it("rolls back if the owning CLI changes after metadata publication", async () => {
		const { receipt: old } = await installed();
		const { ctx, allocation, prepared } = await release("1.0.1");
		const { version } = prepared.receipt;
		ctx.dependencies.checkpoint = async (phase) => {
			if (phase === "metadata_written") await relink(prepared.receipt);
		};
		await expect(
			createInPlaceTransactions(ctx).install(allocation, prepared, old, true, { version }),
		).rejects.toMatchObject({ code: "installation_changed" });
		await expectPair(ctx, old);
		await expectClean(ctx, allocation.stage);
	});

	it.each(["app", "receipt"])(
		"retains an unrecognized %s and the exact backup if rollback is unsafe",
		async (change) => {
			const { receipt: old } = await installed();
			const { ctx, allocation, prepared } = await release("1.0.1");
			const asar = join(ctx.appPath, "Contents/Resources/app.asar");
			const unrelated = { ...old, installId: randomUUID() };
			ctx.dependencies.checkpoint = async (phase) => {
				if (phase !== "metadata_written") return;
				if (change === "app") await writeFile(asar, "unrecognized app");
				else await writeDesktopJson(ctx.receiptPath, unrelated);
			};
			await expect(
				createInPlaceTransactions(ctx).install(allocation, prepared, old, true, {
					version: prepared.receipt.version,
				}),
			).rejects.toMatchObject({ code: "installation_changed" });
			const journal = await pending(ctx);
			expect(await readDesktopJson(ctx.receiptPath)).toEqual(change === "app" ? old : unrelated);
			if (change === "app") expect(await readFile(asar, "utf8")).toBe("unrecognized app");
			else expect(await desktopAppTreeSha256(ctx.appPath, "darwin")).toBe(prepared.receipt.appTreeSha256);
			expect(await desktopAppTreeSha256(join(journal.stage, "backup.app"), "darwin")).toBe(old.appTreeSha256);
			expect(await desktopFileSha256(join(journal.stage, "previous-release-manifest.json"))).toBe(
				old.release?.manifestSha256,
			);
		},
	);

	it.each(["promoted", "metadata_written"])("rolls back a live failure at %s", async (failure) => {
		const { receipt: old } = await installed();
		const { ctx, allocation, prepared } = await release("1.0.1");
		ctx.dependencies.checkpoint = async (phase) => {
			if (phase === failure) throw new Error(`interrupted at ${phase}`);
		};
		await expect(
			createInPlaceTransactions(ctx).install(allocation, prepared, old, true, { version: prepared.receipt.version }),
		).rejects.toThrow(`interrupted at ${failure}`);
		await expectPair(ctx, old);
		await expectClean(ctx, allocation.stage);
	});

	it("retains the committed pair and its journal when cleanup is interrupted", async () => {
		const { receipt: old } = await installed();
		const { ctx, allocation, prepared } = await release("1.0.1");
		ctx.dependencies.checkpoint = async (phase) => {
			if (phase === "receipt_committed") throw new Error("interrupted after commit");
		};
		const result = await createInPlaceTransactions(ctx).install(allocation, prepared, old, true, {
			version: prepared.receipt.version,
		});
		expect(result).toMatchObject({ installId: prepared.receipt.installId, cleanupPending: true });
		await expectPair(ctx, prepared.receipt);
		const journal = await pending(ctx);
		expect(journal).toMatchObject({ oldReceipt: old, newReceipt: prepared.receipt });
		expect(await desktopAppTreeSha256(join(journal.stage, "backup.app"), "darwin")).toBe(old.appTreeSha256);

		// Rebuilding the CLI cannot undo an already committed receipt.
		await createInPlaceTransactions(ctx).recover(journal, await relink(prepared.receipt), false, false);
		await expectPair(ctx, prepared.receipt);
		await expectClean(ctx, allocation.stage);
	});

	it.each(["backed_up", "promoted"] as const)(
		"recovers the matching tree, receipt and manifest after a crash at %s",
		async (phase) => {
			const { receipt: old } = await installed();
			const { ctx, stage, next, manifest } = await interruptedInstall(old, phase);
			await rm(manifest);

			const expected = phase === "promoted" ? next : old;
			const recovered = await createInPlaceTransactions(ctx).recover(await pending(ctx), next.owner, false, false);
			expect(recovered.installId).toBe(expected.installId);
			await expectPair(ctx, expected);
			await expectClean(ctx, stage);
		},
	);

	it.each(["promoted", "metadata_written"] as const)(
		"restores the previous pair after a same-version relink interrupts recovery at %s",
		async (phase) => {
			const { receipt: old } = await installed();
			const { ctx, stage, next } = await interruptedInstall(old, phase);
			const recovered = await createInPlaceTransactions(ctx).recover(
				await pending(ctx),
				await relink(next),
				false,
				false,
			);
			expect(recovered.installId).toBe(old.installId);
			await expectPair(ctx, old);
			await expectClean(ctx, stage);
		},
	);

	it("allows uninstall to withdraw an interrupted first install after relinking", async () => {
		const { ctx, stage, next, manifest } = await interruptedInstall(null, "metadata_written");
		const recovered = await createInPlaceTransactions(ctx).recover(
			await pending(ctx),
			await relink(next),
			true,
			true,
		);
		expect(recovered.installId).toBeUndefined();
		for (const path of [ctx.appPath, ctx.receiptPath, manifest]) expect(await desktopPathExists(path)).toBe(false);
		await expectClean(ctx, stage);
	});

	it.each(["backup", "manifest"])(
		"refuses ambiguous rollback after relinking without overwriting a changed %s",
		async (change) => {
			const { receipt: old } = await installed();
			const { ctx, stage, next, manifest } = await interruptedInstall(old, "promoted");
			const backup = join(stage, "backup.app");
			if (change === "backup") await writeFile(join(backup, "unknown"), "preserve");
			else await writeDesktopJson(manifest, { unknown: true });
			const before = await desktopFileSha256(manifest);
			const originalBackup = await desktopAppTreeSha256(backup, "darwin");
			const journal = await pending(ctx);
			await expect(
				createInPlaceTransactions(ctx).recover(journal, await relink(next), true, false),
			).rejects.toMatchObject({ code: "installation_changed" });
			expect(await desktopFileSha256(manifest)).toBe(before);
			expect(await desktopAppTreeSha256(backup, "darwin")).toBe(originalBackup);
			expect(await desktopAppTreeSha256(ctx.appPath, "darwin")).toBe(next.appTreeSha256);
			expect(await readDesktopJson(ctx.receiptPath)).toEqual(old);
			expect(await pending(ctx)).toEqual(journal);
		},
	);

	it.each(["added", "changed", "replaced"])(
		"retains the entire remaining backup after a file was %s",
		async (change) => {
			const { ctx, receipt } = await installed();
			const journal = await interruptedRemoval(ctx, receipt);
			const backup = join(journal.stage, "backup.app");
			const file = join(backup, change === "added" ? "new.txt" : "Contents/Resources/app.asar");
			const contents = change === "replaced" ? await readFile(file, "utf8") : "unrecognized file";
			if (change === "replaced") await rename(file, join(home, "original.asar"));
			await writeFile(file, contents);
			const before = await desktopAppTreeSha256(backup, "darwin");
			await expect(
				createInPlaceTransactions(ctx).recover(journal, receipt.owner, false, true),
			).rejects.toMatchObject({ code: "installation_changed" });
			expect(await desktopAppTreeSha256(backup, "darwin")).toBe(before);
			expect(await pending(ctx)).toEqual(journal);
		},
	);

	it.each([false, true])("rechecks the full tree for legacy directory-only cleanup (partial: %s)", async (partial) => {
		const { ctx, receipt } = await installed();
		const journal = await interruptedRemoval(ctx, receipt);
		const backup = join(journal.stage, "backup.app");
		const { dev, ino } = await lstat(backup);
		await writeDesktopJson(ctx.journalPath, { ...journal, cleanupBackup: { dev, ino } });
		await rm(join(journal.stage, "cleanupBackup.json"));
		if (partial) await rm(join(backup, "Contents/Resources/app.asar"));
		const recovery = createInPlaceTransactions(ctx).recover(await pending(ctx), receipt.owner, false, true);
		if (partial) {
			await expect(recovery).rejects.toMatchObject({ code: "installation_changed" });
			expect(await desktopPathExists(join(backup, "Contents/Info.plist"))).toBe(true);
			expect(await desktopPathExists(ctx.journalPath)).toBe(true);
		} else {
			await recovery;
			await expectClean(ctx, journal.stage);
		}
	});

	it.skipIf(process.platform === "win32")(
		"resumes deletion of a read-only bundle with a now-dangling framework alias",
		async () => {
			const { ctx, receipt } = await installed();
			const contents = join(ctx.appPath, "Contents");
			await symlink("Resources/app.asar", join(contents, "alias"));
			await chmod(contents, 0o555);
			const linked = { ...receipt, appTreeSha256: await desktopAppTreeSha256(ctx.appPath, "darwin") };
			await writeDesktopJson(ctx.receiptPath, linked);
			const journal = await interruptedRemoval(ctx, linked);
			await rm(join(journal.stage, "backup.app/Contents/Resources/app.asar"));
			await createInPlaceTransactions(ctx).recover(journal, linked.owner, false, true);
			await expectClean(ctx, journal.stage);
		},
	);

	it("resumes a partially removed backup without resurrecting a committed uninstall", async () => {
		const { ctx, receipt } = await installed();
		const uninstall = vi.fn(async (_bootstrap: string) => {});
		ctx.dependencies.presentation = { install: vi.fn(), uninstall };
		const journal = await interruptedRemoval(ctx, receipt);
		await rm(join(journal.stage, "backup.app/Contents/Resources/app.asar"));
		await createInPlaceTransactions(ctx).recover(journal, receipt.owner, false, true);
		expect(uninstall).toHaveBeenCalledTimes(2);
		expect(uninstall).toHaveBeenLastCalledWith(join(journal.stage, "mutation-bootstrap"));
		for (const path of [ctx.appPath, ctx.receiptPath, join(ctx.root, "release-manifest.json")])
			expect(await desktopPathExists(path)).toBe(false);
		await expectClean(ctx, journal.stage);
	});
});
