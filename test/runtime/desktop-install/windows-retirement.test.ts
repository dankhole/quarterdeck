import { randomUUID } from "node:crypto";
import { cp, link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktopResourcePathsForPlatform } from "../../../desktop/scripts/desktop-resource-paths.mjs";
import { windowsInstallationLimits } from "../../../desktop/scripts/windows-installation-policy.mjs";
import { desktopPhysicalFileSystem as fs } from "../../../src/desktop-install/files.js";
import { desktopApplicationBundleId } from "../../../src/desktop-install/receipt.js";
import * as transactions from "../../../src/desktop-install/transaction-files.js";
import { desktopPathExists, writeDesktopJson } from "../../../src/desktop-install/transaction-files.js";
import { removeBackup, sealBackup } from "../../../src/desktop-install/windows-activation-files.js";
import { stagePath, type WindowsActivationJournal } from "../../../src/desktop-install/windows-activation-journal.js";
import { inspectWindowsDesktopApp } from "../../../src/desktop-install/windows-app-identity.js";
import {
	assertWindowsStorageAvailable,
	collectWindowsGenerations,
	retireWindowsGeneration,
	windowsRetirementStatus,
} from "../../../src/desktop-install/windows-retirement.js";
import { directoryIdentity, inventory } from "../../../src/desktop-install/windows-retirement-tree.js";
import {
	createWindowsSelection,
	selectedWindowsReceipt,
	windowsPayloadPath,
	windowsReceiptPath,
} from "../../../src/desktop-install/windows-selection.js";
import { createInstallerDependencies } from "./fixture.js";

let home: string;
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "quarterdeck-retirement-"));
});
afterEach(async () => {
	vi.restoreAllMocks();
	await rm(home, { recursive: true, force: true });
});

async function fixture() {
	const { dependencies } = await createInstallerDependencies(home);
	const root = dependencies.managedRoot;
	const appPath = join(home, "Programs", "Quarterdeck");
	const release = vi.fn(async () => {});
	const acquireMutation = vi.fn(async (_bootstrap: string, _lock: string) => release);
	const ctx = {
		root,
		appPath,
		dependencies: { ...dependencies, platform: "win32" as const, arch: "x64", appPath, acquireMutation },
	};
	const { identity } = dependencies.owner;
	const bundle = {
		...identity,
		platform: "win32",
		arch: "x64",
		desktopLaunchProtocolVersion: 1,
		distributionMode: "local",
		signedDistribution: false,
		expectedTeamId: null,
		updateAuthority: "npm",
		channel: "stable",
		electronVersion: "44.5.1",
		nodeVersion: "22.22.2",
		nodeAbi: "127",
		runtimeLockSha256: "b".repeat(64),
		nodeArchive: { filename: "node.zip", sha256: "c".repeat(64) },
	};
	// Synthetic PE headers only. Admission is injected and no candidate is executed.
	const pe = Buffer.alloc(70);
	pe.write("MZ");
	pe.writeUInt32LE(64, 60);
	pe.write("PE", 64);
	pe.writeUInt16LE(0x8664, 68);
	const launcher = Buffer.concat([pe, Buffer.from("Quarterdeck-Windows-Selector-v3")]);
	const source = join(home, "stage", "Quarterdeck.app");
	const files: Record<string, string | Buffer> = {
		"runtime/dist/build-manifest.json": JSON.stringify(identity),
		"runtime/bundle-manifest.json": JSON.stringify(bundle),
		"runtime/release-policy.json": JSON.stringify({ ...bundle, repository: "dankhole/quarterdeck" }),
		"desktop-shell.json": JSON.stringify({
			...identity,
			name: "quarterdeck-desktop",
			bundleId: desktopApplicationBundleId,
		}),
		"runtime/installation-admission.exe": launcher,
		"../../Quarterdeck.exe": launcher,
	};
	for (const name of [
		...desktopResourcePathsForPlatform("win32"),
		"runtime/node_modules/node-pty/prebuilds/win32-x64/conpty.node",
		"runtime/node_modules/node-pty/prebuilds/win32-x64/conpty_console_list.node",
		"../Quarterdeck.exe",
		"../../Quarterdeck.exe",
	]) {
		const path = join(source, "host/resources", name);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, files[name] ?? pe);
	}
	await mkdir(appPath, { recursive: true });
	for (const name of ["Quarterdeck.exe", "Quarterdeck-watch.exe"]) await writeFile(join(appPath, name), launcher);
	const { appTreeSha256, appAsarSha256 } = await inspectWindowsDesktopApp(source, identity.version, "x64");
	async function generation() {
		const id = randomUUID();
		const path = windowsPayloadPath(appPath, id);
		const receipt = windowsReceiptPath(root, id);
		await cp(source, path, { recursive: true });
		await mkdir(dirname(receipt), { recursive: true });
		await writeDesktopJson(receipt, {
			schemaVersion: 2,
			managedBy: "quarterdeck-npm",
			installId: id,
			version: identity.version,
			arch: "x64",
			source: "local",
			distributionMode: "local",
			appPath,
			bundleId: desktopApplicationBundleId,
			buildId: identity.buildId,
			appAsarSha256,
			appTreeSha256,
			desktopLaunchProtocolVersion: 1,
			updatesEnabled: false,
			owner: dependencies.owner,
			signing: { verified: false, teamId: null },
			release: null,
		});
		return {
			id,
			path,
			receipt,
			selection: await createWindowsSelection(root, appPath, id),
			lock: join(root, `generation-${id}.lock`),
			record: join(root, "retired", `${id}.json`),
		};
	}
	const old = await generation();
	const current = await generation();
	const selector = join(root, "managed-installation.json");
	await writeDesktopJson(selector, current.selection);
	await retireWindowsGeneration(ctx, old.selection);
	const bootstrap = join(current.path, "host/resources/runtime/installation-admission.exe");
	return {
		ctx,
		current,
		old,
		selector,
		source,
		bootstrap,
		generation,
		acquireMutation,
		release,
		collect: (strict = false) => collectWindowsGenerations(ctx, bootstrap, strict),
	};
}

// Inject only the inventory's bigint sizes. Hashing and verification still read the real small files.
function injectInventorySizes(sizes: Map<string, number>) {
	const lstat = fs.lstat;
	vi.spyOn(fs, "lstat").mockImplementation(async (path, options) => {
		const info = await lstat(path, options);
		const size = sizes.get(String(path));
		if (options?.bigint && size !== undefined) info.size = BigInt(size);
		return info;
	});
}

describe("Windows retirement under exclusive selector admission", () => {
	it("seals a full payload plus both maximum stable dispatchers and resumes after one is removed", async () => {
		const { ctx, current, collect, bootstrap } = await fixture();
		await collect(true);
		const oldReceipt = await selectedWindowsReceipt(ctx.root, ctx.appPath, current.selection);
		const id = randomUUID();
		const stage = stagePath(ctx.appPath, id);
		await mkdir(stage);
		const { dev, ino } = await fs.lstat(bootstrap);
		const backup = join(stage, "backup.app");
		await rename(ctx.appPath, backup);
		const { device, id: backupId } = await directoryIdentity(backup);
		const intent: WindowsActivationJournal = {
			schemaVersion: 3,
			id,
			stage,
			stageDirectory: (await directoryIdentity(stage)).id,
			bootstrap: { dev, ino, sha256: current.selection.dispatcherSha256 },
			oldReceipt,
			previousSelector: current.selection,
			newReceipt: null,
			newSelector: null,
			publication: null,
			backup: backupId,
			cleanupSha256: null,
		};
		const payload = windowsPayloadPath(backup, current.id);
		const host = join(payload, "host", "Quarterdeck.exe");
		const padding = windowsInstallationLimits.payloadBytes - (await inventory(payload, device)).bytes;
		const launcher = join(backup, "Quarterdeck.exe");
		injectInventorySizes(
			new Map([
				[host, (await fs.lstat(host)).size + padding],
				[launcher, windowsInstallationLimits.dispatcherBytes],
				[join(backup, "Quarterdeck-watch.exe"), windowsInstallationLimits.dispatcherBytes],
			]),
		);
		intent.cleanupSha256 = await sealBackup(ctx, intent);
		await rm(launcher);
		await removeBackup(ctx, intent);
		expect(await desktopPathExists(backup)).toBe(false);
		expect(await desktopPathExists(current.receipt)).toBe(false);
	});

	it("does not lend dispatcher capacity to a payload, legacy tree, or the other dispatcher", async () => {
		const { payloadBytes, dispatcherBytes, inventoryEntries } = windowsInstallationLimits;
		const root = join(home, "backup.app");
		const payload = windowsPayloadPath(root, randomUUID());
		await mkdir(payload, { recursive: true });
		const { device } = await directoryIdentity(root);
		const nested = join(payload, "Quarterdeck.exe");
		const launcher = join(root, "Quarterdeck.exe");
		const watcher = join(root, "Quarterdeck-watch.exe");
		for (const path of [nested, launcher, watcher]) await writeFile(path, "x");
		const sizes = new Map([[nested, payloadBytes]]);
		injectInventorySizes(sizes);
		const selected = () => inventory(root, device, true, "selected-backup");
		const { bytes, entries } = await selected();
		expect(bytes).toBe(payloadBytes + 2);
		// Replace the one nested file with the maximum number of payload children.
		expect(entries.length - 1 + 60_000).toBe(inventoryEntries);
		await expect(inventory(root, device, true)).rejects.toMatchObject({ code: "installation_changed" });
		sizes.set(nested, payloadBytes + 1);
		await expect(selected()).rejects.toMatchObject({ code: "installation_changed" });
		await expect(inventory(payload, device)).rejects.toMatchObject({ code: "installation_changed" });
		sizes.delete(nested);
		for (const path of [launcher, watcher]) {
			sizes.set(path, dispatcherBytes + 1);
			await expect(selected()).rejects.toMatchObject({ code: "installation_changed" });
			sizes.delete(path);
		}
	});

	it("retains busy bytes, reports without admission and only deletes after generation drain", async () => {
		const f = await fixture();
		const record = await readFile(f.old.record);
		await retireWindowsGeneration(f.ctx, f.old.selection);
		const status = await windowsRetirementStatus(f.ctx);
		expect(status).toMatchObject({ count: 1, deferred: true });
		expect(status.bytes).toBeGreaterThan(0);
		expect(f.acquireMutation).not.toHaveBeenCalled();
		f.acquireMutation.mockRejectedValueOnce(new Error("busy"));
		await f.collect();
		expect(await readFile(f.old.record)).toEqual(record);
		expect(await windowsRetirementStatus(f.ctx)).toEqual(status);
		await f.collect();
		expect(f.acquireMutation.mock.calls).toEqual([
			[f.bootstrap, f.old.lock],
			[f.bootstrap, f.old.lock],
		]);
		expect(f.release).toHaveBeenCalledOnce();
		expect(await desktopPathExists(f.old.path)).toBe(false);
		expect(await desktopPathExists(f.old.receipt)).toBe(false);
		expect(await desktopPathExists(f.current.path)).toBe(true);
		expect(await windowsRetirementStatus(f.ctx)).toEqual({ count: 0, bytes: 0, deferred: false });
	});

	it("stages both retirement writes outside retired/ and ignores only unpublished reservations", async () => {
		const writes = vi.spyOn(transactions, "writeDesktopJson");
		const f = await fixture();
		const legacy = join(dirname(f.old.record), `.json-${randomUUID()}`);
		await rename(f.old.record, legacy);
		// Even a complete unpublished intent cannot identify an otherwise unknown generation.
		await expect(f.collect(true)).rejects.toMatchObject({ code: "installation_changed" });
		expect(await desktopPathExists(f.old.path)).toBe(true);
		await retireWindowsGeneration(f.ctx, f.old.selection);
		const partial = join(dirname(f.old.record), `.json-${randomUUID()}`);
		await writeFile(partial, "{");
		expect(await windowsRetirementStatus(f.ctx)).toMatchObject({ count: 1 });
		const stats = await fs.statfs(f.source, { bigint: true });
		vi.spyOn(fs, "statfs").mockResolvedValue({ ...stats, bavail: 1024n ** 3n });
		await assertWindowsStorageAvailable(f.ctx, f.source);
		await f.collect(true);
		expect(await desktopPathExists(f.old.record)).toBe(false);
		expect(await desktopPathExists(legacy)).toBe(true);
		expect(await readFile(partial, "utf8")).toBe("{");
		const dirs = writes.mock.calls.filter(([path]) => path === f.old.record).map(([, , directory]) => directory);
		expect(dirs).toEqual([f.ctx.root, f.ctx.root, f.ctx.root]);
	});

	it("retains native pre-publication files without treating them as launch evidence or lock admission", async () => {
		const f = await fixture();
		const pending = [f.old, f.current].map(({ lock }) => `${lock}.pending-launch-{${randomUUID().toUpperCase()}}`);
		for (const path of pending) await writeFile(path, "partial");
		f.acquireMutation.mockRejectedValueOnce(new Error("busy"));
		await expect(f.collect(true)).rejects.toThrow("busy");
		expect(await desktopPathExists(f.old.path)).toBe(true);
		await f.collect();
		expect(await desktopPathExists(f.old.path)).toBe(false);
		await f.collect(true); // Previous generation no longer has a retirement record.
		for (const path of pending) expect(await readFile(path, "utf8")).toBe("partial");
	});

	it("refuses unknown, linked, or non-file reservations and any surviving published evidence", async () => {
		const f = await fixture();
		const pending = `${f.old.lock}.pending-launch-{${randomUUID().toUpperCase()}}`;
		const legacy = join(dirname(f.old.record), `.json-${randomUUID()}`);
		const target = join(home, "unrelated");
		await writeFile(target, "unrelated");
		for (const path of [legacy, pending]) {
			await link(target, path);
			await expect(f.collect(true)).rejects.toThrow();
			await rm(path);
			await mkdir(path);
			await expect(f.collect(true)).rejects.toThrow();
			await fs.rmdir(path);
		}
		for (const path of [
			`${legacy}.extra`,
			`${pending}.extra`,
			`${f.old.lock}.pending-launch-{not-a-guid}`,
			`${f.old.lock}.launch-{${randomUUID().toUpperCase()}}`,
		]) {
			await writeFile(path, "preserve");
			await f.collect();
			await expect(f.collect(true)).rejects.toThrow();
			expect(await readFile(path, "utf8")).toBe("preserve");
			expect(await desktopPathExists(f.old.path)).toBe(true);
			await rm(path);
		}
	});

	it("preflights all generations before strict removal, never reacquiring selected admission", async () => {
		const f = await fixture();
		const another = await f.generation();
		await retireWindowsGeneration(f.ctx, another.selection);
		f.acquireMutation.mockResolvedValueOnce(f.release).mockRejectedValueOnce(new Error("occupied"));
		await expect(f.collect(true)).rejects.toThrow("occupied");
		for (const item of [f.old, another]) expect(await desktopPathExists(item.path)).toBe(true);
		await f.collect(true);
		expect(f.acquireMutation.mock.calls.every(([, lock]) => lock !== f.current.lock)).toBe(true);
		expect(await windowsRetirementStatus(f.ctx)).toMatchObject({ count: 0, deferred: false });
	});

	it.each(["journal", "reselected", "receipt", "host", "watcher", "unknown", "alias", "junction", "replaced"])(
		"refuses %s and preserves all evidence",
		async (fault) => {
			const f = await fixture();
			const { root, appPath } = f.ctx;
			if (fault === "journal") await writeFile(join(root, "transaction.json"), "pending");
			if (fault === "reselected") await writeDesktopJson(f.selector, f.old.selection);
			if (fault === "receipt") await writeFile(f.current.receipt, "{}");
			if (fault === "host") await writeFile(join(f.current.path, "host/Quarterdeck.exe"), "changed");
			if (fault === "watcher") await writeFile(join(appPath, "Quarterdeck-watch.exe"), "changed");
			if (fault === "unknown") await writeFile(join(f.old.path, "unknown"), "preserve");
			if (fault === "alias") await link(join(f.old.path, "Quarterdeck.exe"), join(home, "alias"));
			if (fault === "junction") await symlink(f.current.path, join(f.old.path, "other"), "junction");
			if (fault === "replaced") {
				await rename(f.old.path, join(home, "original"));
				await cp(f.source, f.old.path, { recursive: true });
			}
			await f.collect();
			await expect(f.collect(true)).rejects.toThrow();
			for (const path of [f.old.record, f.old.path, f.old.receipt, f.current.path])
				expect(await desktopPathExists(path)).toBe(true);
		},
	);

	it("never repairs corrupt retirement evidence or trusts a changed selector after acquiring the generation", async () => {
		const f = await fixture();
		f.acquireMutation.mockImplementationOnce(async () => {
			await writeDesktopJson(f.selector, f.old.selection);
			return f.release;
		});
		await f.collect();
		expect(f.release).toHaveBeenCalledOnce();
		expect(await desktopPathExists(f.old.path)).toBe(true);
		await writeDesktopJson(f.selector, f.current.selection);
		await writeFile(f.old.record, "incomplete");
		await expect(retireWindowsGeneration(f.ctx, f.old.selection)).rejects.toThrow();
		await f.collect();
		await expect(f.collect(true)).rejects.toThrow();
		expect(await readFile(f.old.record, "utf8")).toBe("incomplete");
		expect(await desktopPathExists(f.old.path)).toBe(true);
	});

	it("does not orphan unknown version, metadata, or native evidence on uninstall", async () => {
		const f = await fixture();
		const id = randomUUID();
		for (const path of [
			join(f.ctx.appPath, "versions", id),
			join(f.ctx.root, "generations", id),
			join(f.ctx.root, `generation-${id}.lock.launch-evidence`),
		]) {
			await mkdir(path);
			await expect(f.collect(true)).rejects.toThrow();
			expect(await desktopPathExists(f.old.path)).toBe(true);
			await fs.rmdir(path);
		}
	});

	it("resumes partial deletion only for exact sealed survivors", async () => {
		const f = await fixture();
		const unlink = fs.unlink.bind(fs);
		const interrupted = vi
			.spyOn(fs, "unlink")
			.mockImplementationOnce(unlink)
			.mockRejectedValueOnce(new Error("sharing violation"));
		await f.collect();
		expect(interrupted).toHaveBeenCalledTimes(2);
		interrupted.mockRestore();
		const extra = join(f.old.path, "inserted.txt");
		await writeFile(extra, "unknown");
		await expect(f.collect(true)).rejects.toThrow();
		expect(await readFile(extra, "utf8")).toBe("unknown");
		expect(await desktopPathExists(f.old.record)).toBe(true);
		await rm(extra);
		await f.collect(true);
		expect(await desktopPathExists(f.old.record)).toBe(false);
	});

	it("budgets the selected build as retained without assuming that collection will succeed", async () => {
		const f = await fixture();
		for (let i = 1; i < 8; i++) await retireWindowsGeneration(f.ctx, (await f.generation()).selection);
		await expect(assertWindowsStorageAvailable(f.ctx, f.source)).rejects.toThrow("eight retained builds");
		expect(await windowsRetirementStatus(f.ctx)).toMatchObject({ count: 8, deferred: true });
		expect(f.acquireMutation).not.toHaveBeenCalled();
	}, 15_000);

	it("declines insufficient staging headroom without eviction or mutation", async () => {
		const f = await fixture();
		const stats = await fs.statfs(f.source, { bigint: true });
		const disk = vi.spyOn(fs, "statfs").mockResolvedValue({ ...stats, bavail: 1n });
		await expect(assertWindowsStorageAvailable(f.ctx, f.source)).rejects.toThrow("1 GiB");
		disk.mockResolvedValue({ ...stats, bavail: 1024n ** 3n });
		await assertWindowsStorageAvailable(f.ctx, f.source);
		expect(f.acquireMutation).not.toHaveBeenCalled();
		expect(await desktopPathExists(f.old.record)).toBe(true);
	});
});
