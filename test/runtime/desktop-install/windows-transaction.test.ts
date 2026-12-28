import { randomUUID } from "node:crypto";
import { cp, link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	desktopResourcePathsForPlatform,
	WINDOWS_ADMISSION_ISOLATION_PATH,
} from "../../../desktop/scripts/desktop-resource-paths.mjs";
import * as privateStorage from "../../../src/core/private-directory.js";
import { desktopAppTreeSha256, desktopFileSha256, readDesktopJson } from "../../../src/desktop-install/files.js";
import { createDesktopInstallationService } from "../../../src/desktop-install/index.js";
import * as transactionStorage from "../../../src/desktop-install/private-directory.js";
import {
	desktopApplicationBundleId,
	type ManagedDesktopInstallationReceipt,
	managedDesktopInstallationReceiptFilename,
	managedDesktopInstallationReceiptSchema,
} from "../../../src/desktop-install/receipt.js";
import { writeDesktopStageOwner } from "../../../src/desktop-install/staging.js";
import { writeDesktopJson } from "../../../src/desktop-install/transaction-files.js";
import type { DesktopInstallation, DesktopInstallationDependencies } from "../../../src/desktop-install/types.js";
import {
	createWindowsSelection,
	readWindowsSelection,
	windowsPayloadPath,
	windowsReceiptPath,
	windowsSelectionSchema,
} from "../../../src/desktop-install/windows-selection.js";
import * as processIdentity from "../../../src/server/runtime-process-identity.js";
import { createInstallerDependencies } from "./fixture.js";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "quarterdeck-windows-transaction-"));
	// Exercise real transaction files without invoking Windows ACL tools or a native helper.
	vi.spyOn(privateStorage, "ensurePrivateDirectory").mockImplementation(async (path) => {
		await mkdir(path, { recursive: true, mode: 0o700 });
	});
	vi.spyOn(transactionStorage, "assertDesktopPrivateDirectory").mockResolvedValue();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await rm(root, { recursive: true, force: true });
});

async function fixture() {
	const { dependencies } = await createInstallerDependencies(root);
	const { identity } = dependencies.owner;
	const source = join(root, "source");
	const resources = join(source, "host/resources");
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
	// Just the DOS/PE header fields inspected by the real Windows verifier. Not runnable.
	const pe = Buffer.alloc(70);
	pe.write("MZ");
	pe.writeUInt32LE(64, 60);
	pe.write("PE", 64);
	pe.writeUInt16LE(0x8664, 68);
	const earlyDispatcher = Buffer.concat([pe, Buffer.from("Quarterdeck-Windows-Selector-v3")]);
	const dispatcher = Buffer.concat([earlyDispatcher, Buffer.from("Quarterdeck-Windows-Forward-Selector-SHA256-v1")]);
	const files: Record<string, string | Buffer> = {
		"../../Quarterdeck.exe": dispatcher,
		"runtime/installation-admission.exe": dispatcher,
		"runtime/dist/build-manifest.json": JSON.stringify(identity),
		"runtime/bundle-manifest.json": JSON.stringify(bundle),
		"runtime/release-policy.json": JSON.stringify({ ...bundle, repository: "dankhole/quarterdeck" }),
		"desktop-shell.json": JSON.stringify({
			...identity,
			name: "quarterdeck-desktop",
			bundleId: desktopApplicationBundleId,
		}),
		"runtime/bin/node.exe": Buffer.concat([pe, Buffer.from("node")]),
	};
	for (const name of [
		...desktopResourcePathsForPlatform("win32"),
		"runtime/node_modules/node-pty/prebuilds/win32-x64/conpty.node",
		"runtime/node_modules/node-pty/prebuilds/win32-x64/conpty_console_list.node",
		"../Quarterdeck.exe",
		"../../Quarterdeck.exe",
	]) {
		const path = join(resources, name);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, files[name] ?? pe);
	}
	const presentation = { install: vi.fn(async () => {}), uninstall: vi.fn(async () => {}) };
	// Selector admission can overlap a distinct generation lock, never another lease on the same file.
	const locks = new Set<string>();
	const acquireMutation = vi.fn(async (_bootstrap: string, lock: string) => {
		if (locks.has(lock)) throw new Error("installation in use");
		locks.add(lock);
		return async () => {
			locks.delete(lock);
		};
	});
	const appPath = join(root, "Programs/Quarterdeck");
	const checkpoint = vi.fn<NonNullable<DesktopInstallationDependencies["checkpoint"]>>();
	const service = createDesktopInstallationService({
		...dependencies,
		checkpoint,
		appPath,
		platform: "win32",
		arch: "x64",
		acquireMutation,
		presentation,
	});
	return {
		...service,
		...dependencies,
		checkpoint,
		async expectLaunch(installed: DesktopInstallation) {
			expect(await service.validateDesktopInstallationForLaunch()).toEqual({
				...installed,
				windowsAdmissionIsolationSha256: await desktopFileSha256(join(resources, WINDOWS_ADMISSION_ISOLATION_PATH)),
			});
		},
		earlyDispatcher,
		appPath,
		acquireMutation,
		presentation,
		selector: join(dependencies.managedRoot, managedDesktopInstallationReceiptFilename),
		options: { version: identity.version, from: source },
		journal: join(dependencies.managedRoot, "transaction.json"),
	};
}

/** A fixed-tree v2 receipt and pre-selector launcher, not a new installation passed off as legacy. */
async function seedLegacy(f: Awaited<ReturnType<typeof fixture>>) {
	await mkdir(f.managedRoot, { mode: 0o700 });
	await cp(f.options.from, f.appPath, { recursive: true });
	await rm(join(f.appPath, "host/resources", WINDOWS_ADMISSION_ISOLATION_PATH));
	const launcher = await readFile(join(f.appPath, "host/Quarterdeck.exe"));
	await writeFile(join(f.appPath, "Quarterdeck.exe"), launcher);
	await writeFile(join(f.appPath, "host/resources/runtime/installation-admission.exe"), launcher);
	const receipt: ManagedDesktopInstallationReceipt = {
		schemaVersion: 2,
		managedBy: "quarterdeck-npm",
		installId: randomUUID(),
		version: f.options.version,
		arch: "x64",
		source: "local",
		distributionMode: "local",
		appPath: f.appPath,
		bundleId: desktopApplicationBundleId,
		buildId: f.owner.identity.buildId,
		appAsarSha256: await desktopFileSha256(join(f.appPath, "host/resources/app.asar")),
		appTreeSha256: await desktopAppTreeSha256(f.appPath, "win32"),
		desktopLaunchProtocolVersion: 1,
		updatesEnabled: false,
		owner: f.owner,
		signing: { verified: false, teamId: null },
		release: null,
	};
	await writeDesktopJson(f.selector, receipt);
	return receipt;
}

async function createStage(appPath: string) {
	const id = randomUUID();
	const stage = join(dirname(appPath), `.Quarterdeck-install-${id}`);
	await mkdir(stage, { recursive: true, mode: 0o700 });
	return { id, stage };
}

describe("Windows installer staging", () => {
	it.each(["missing", "wrong architecture"])("rejects a %s admission isolation module", async (fault) => {
		const f = await fixture();
		const module = join(f.options.from, "host/resources", WINDOWS_ADMISSION_ISOLATION_PATH);
		if (fault === "missing") await rm(module);
		else {
			const bytes = await readFile(module);
			bytes.writeUInt16LE(0xaa64, 68);
			await writeFile(module, bytes);
		}
		await expect(f.ensureDesktopInstallation(f.options)).rejects.toMatchObject({ code: "invalid_artifact" });
		expect(f.acquireMutation).not.toHaveBeenCalled();
	});

	it("pins the verified admission isolation module in local receipts", async () => {
		const f = await fixture();
		const installed = await f.ensureDesktopInstallation(f.options);
		const receipt = managedDesktopInstallationReceiptSchema.parse(await readDesktopJson(installed.receiptPath));
		expect(receipt.windowsAdmissionIsolationSha256).toBe(
			await desktopFileSha256(join(f.options.from, "host/resources", WINDOWS_ADMISSION_ISOLATION_PATH)),
		);
		expect(
			managedDesktopInstallationReceiptSchema.safeParse({ ...receipt, windowsAdmissionIsolationSha256: "invalid" })
				.success,
		).toBe(false);
	});

	it("reclaims four empty legacy stages only after admission, without removing late contents", async () => {
		const f = await fixture();
		const stages = await Promise.all(Array.from({ length: 4 }, () => createStage(f.appPath)));
		const late = join(stages[0].stage, "unrecognized.txt");
		const release = vi.fn(async () => {});
		f.acquireMutation.mockImplementationOnce(async () => {
			for (const { stage } of stages) expect(await readdir(stage)).toEqual([]);
			await writeFile(late, "preserve");
			return release;
		});
		expect(await f.ensureDesktopInstallation(f.options)).toMatchObject({ cleanupPending: false });
		expect(release).toHaveBeenCalledOnce();
		expect(await readFile(late, "utf8")).toBe("preserve");
		for (const { stage } of stages.slice(1)) await expect(lstat(stage)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("finishes orphan cleanup during admitted shortcut repair but retains a substituted stage", async () => {
		const f = await fixture();
		const installed = await f.ensureDesktopInstallation(f.options);
		const { stage: empty } = await createStage(f.appPath);
		const { id, stage } = await createStage(f.appPath);
		await writeDesktopStageOwner(stage, id, f.appPath, f.owner, f.stageIdentity);
		vi.spyOn(processIdentity, "readRuntimeHostIdentity").mockResolvedValue(f.stageIdentity.host);
		vi.spyOn(processIdentity, "inspectRuntimeProcess").mockImplementationOnce(async () => {
			await rename(stage, join(root, "original-stage"));
			await mkdir(stage);
			await writeFile(join(stage, "payload"), "preserve");
			return "dead";
		});
		expect(await f.ensureDesktopInstallation({ version: installed.version })).toEqual(installed);
		await expect(lstat(empty)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(join(stage, "payload"), "utf8")).toBe("preserve");
	});

	it("retains unverified entries without blocking a fresh download or subsequent repair", async () => {
		const f = await fixture();
		const { stage: unmarked } = await createStage(f.appPath);
		await writeFile(join(unmarked, "payload"), "preserve");
		const { stage: malformed } = await createStage(f.appPath);
		await writeFile(join(malformed, "stage-owner.json"), "not JSON");
		const { stage: nonPrivate } = await createStage(f.appPath);
		vi.mocked(transactionStorage.assertDesktopPrivateDirectory).mockImplementation(async (stage) => {
			if (stage === nonPrivate) throw new Error("wrong DACL");
		});
		const target = join(root, "unrelated");
		await mkdir(target);
		const junction = join(dirname(f.appPath), `.Quarterdeck-install-${randomUUID()}`);
		await symlink(target, junction, "junction");
		const invalidName = join(dirname(f.appPath), `.Quarterdeck-install-${"a".repeat(36)}`);
		await mkdir(invalidName);
		await expect(f.ensureDesktopInstallation({ version: f.options.version })).rejects.toThrow("Unexpected download");
		expect(f.acquireMutation).not.toHaveBeenCalled();
		expect(await f.ensureDesktopInstallation(f.options)).toMatchObject({ cleanupPending: false });
		expect(await readFile(join(unmarked, "payload"), "utf8")).toBe("preserve");
		expect(await readFile(join(malformed, "stage-owner.json"), "utf8")).toBe("not JSON");
		expect(await readdir(nonPrivate)).toEqual([]);
		expect(await readdir(invalidName)).toEqual([]);
		expect((await lstat(junction)).isSymbolicLink()).toBe(true);
		expect(await readdir(target)).toEqual([]);
	});

	it("limits recognized concurrent attempts and reaps only proven-dead, unprotected stages", async () => {
		const f = await fixture();
		vi.spyOn(processIdentity, "readRuntimeHostIdentity").mockResolvedValue(f.stageIdentity.host);
		const inspect = vi.spyOn(processIdentity, "inspectRuntimeProcess").mockResolvedValue("live");
		const stages = await Promise.all(Array.from({ length: 4 }, () => createStage(f.appPath)));
		for (const { id, stage } of stages) {
			await writeDesktopStageOwner(stage, id, f.appPath, f.owner, {
				...f.stageIdentity,
				process: { pid: process.pid, creationIdentity: id },
			});
		}
		await expect(f.ensureDesktopInstallation({ version: f.options.version })).rejects.toThrow("Four private");
		expect(f.download).not.toHaveBeenCalled();
		await expect(f.ensureDesktopInstallation(f.options)).rejects.toThrow("Four private");
		expect(inspect).toHaveBeenCalledTimes(4);
		const [dead, uncertain, backup, mounted] = stages;
		await mkdir(join(backup.stage, "backup.app"));
		await symlink(f.options.from, join(mounted.stage, "mount"), "junction");
		inspect.mockImplementation(async ({ creationIdentity }) =>
			creationIdentity === uncertain.id ? "unknown" : "dead",
		);
		expect(await f.ensureDesktopInstallation(f.options)).toMatchObject({ cleanupPending: false });
		await expect(lstat(dead.stage)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readdir(uncertain.stage)).toEqual(["stage-owner.json"]);
		expect(await readdir(join(backup.stage, "backup.app"))).toEqual([]);
		expect((await lstat(join(mounted.stage, "mount"))).isSymbolicLink()).toBe(true);
	});
});

describe("Windows installation transaction boundaries", () => {
	it("keeps early v3 readable and removable but blocks replacement behind its verified stable pair", async () => {
		const f = await fixture();
		const installed = await f.ensureDesktopInstallation(f.options);
		const payload = windowsPayloadPath(f.appPath, installed.installId);
		for (const path of [
			join(f.appPath, "Quarterdeck.exe"),
			join(f.appPath, "Quarterdeck-watch.exe"),
			join(payload, "Quarterdeck.exe"),
			join(payload, "host/resources/runtime/installation-admission.exe"),
		])
			await writeFile(path, f.earlyDispatcher);
		const receipt = JSON.parse(await readFile(installed.receiptPath, "utf8"));
		await rm(join(payload, "host/resources", WINDOWS_ADMISSION_ISOLATION_PATH));
		delete receipt.windowsAdmissionIsolationSha256;
		receipt.appTreeSha256 = await desktopAppTreeSha256(payload, "win32");
		receipt.windowsLauncherSha256 = await desktopFileSha256(join(payload, "Quarterdeck.exe"));
		delete receipt.windowsAppFingerprint;
		await writeDesktopJson(installed.receiptPath, receipt);
		const old = await createWindowsSelection(f.managedRoot, f.appPath, installed.installId);
		await writeDesktopJson(f.selector, old);
		expect((await f.getDesktopInstallationStatus()).state).toBe("ready");
		expect((await f.ensureDesktopInstallation({ version: installed.version })).installId).toBe(old.installId);
		await expect(f.ensureDesktopInstallation({ ...f.options, replaceOwner: true })).rejects.toThrow(
			/finish all commands.*quarterdeck desktop uninstall.*quarterdeck desktop install/u,
		);
		expect(await readWindowsSelection(f.managedRoot)).toEqual(old);
		expect(await readdir(join(f.appPath, "versions"))).toEqual([old.installId]);
		expect((await f.validateDesktopInstallationForLaunch()).installId).toBe(old.installId);
		expect(await f.uninstallDesktopInstallation()).toMatchObject({ removed: true });
	});

	it("rejects a v3-only candidate before draining or removing a verified missing root", async () => {
		const f = await fixture();
		await f.ensureDesktopInstallation(f.options);
		const selected = await readWindowsSelection(f.managedRoot);
		await rm(f.appPath, { recursive: true });
		for (const file of ["Quarterdeck.exe", "host/resources/runtime/installation-admission.exe"])
			await writeFile(join(f.options.from, file), f.earlyDispatcher);
		f.acquireMutation.mockClear();
		await expect(f.ensureDesktopInstallation(f.options)).rejects.toMatchObject({ code: "invalid_artifact" });
		expect(f.acquireMutation).not.toHaveBeenCalled();
		expect(await readWindowsSelection(f.managedRoot)).toEqual(selected);
	});

	it("retains the legacy app if the caller's npm slot changes during uninstall admission", async () => {
		const f = await fixture();
		const legacy = await seedLegacy(f);
		const release = vi.fn(async () => {});
		f.acquireMutation.mockImplementationOnce(async () => {
			await rm(f.owner.packageSlot);
			return release;
		});
		await expect(f.uninstallDesktopInstallation()).rejects.toMatchObject({ code: "installation_changed" });
		expect(release).toHaveBeenCalledOnce();
		expect(f.presentation.uninstall).not.toHaveBeenCalled();
		expect(await readDesktopJson(f.selector)).toEqual(legacy);
		expect(await desktopAppTreeSha256(f.appPath, "win32")).toBe(legacy.appTreeSha256);
	});

	it("does not finish a pending legacy uninstall for a caller whose npm slot changed during admission", async () => {
		const f = await fixture();
		const legacy = await seedLegacy(f);
		f.checkpoint.mockImplementationOnce(async (phase) => {
			if (phase === "cleanup_authorized") throw new Error("interrupted backup deletion");
		});
		expect(await f.uninstallDesktopInstallation()).toMatchObject({ removed: true, cleanupPending: true });
		const journal = await readFile(f.journal, "utf8");
		const { stage } = JSON.parse(journal);
		const release = vi.fn(async () => {});
		f.acquireMutation.mockImplementationOnce(async () => {
			await rm(f.owner.packageSlot);
			return release;
		});
		await expect(f.uninstallDesktopInstallation()).rejects.toMatchObject({ code: "installation_changed" });
		expect(release).toHaveBeenCalledOnce();
		expect(f.presentation.uninstall).toHaveBeenCalledOnce();
		expect(await readFile(f.journal, "utf8")).toBe(journal);
		expect(await desktopAppTreeSha256(join(stage, "backup.app"), "win32")).toBe(legacy.appTreeSha256);
	});

	it("migrates a verified fixed tree to a selected payload without moving the public path", async () => {
		const f = await fixture();
		const legacy = await seedLegacy(f);
		expect((await f.validateDesktopInstallationForLaunch()).installId).toBe(legacy.installId);
		const installed = await f.ensureDesktopInstallation(f.options);
		expect(installed.installId).not.toBe(legacy.installId);
		expect(installed).toMatchObject({
			appPath: f.appPath,
			physicalAppPath: windowsPayloadPath(f.appPath, installed.installId),
			receiptPath: windowsReceiptPath(f.managedRoot, installed.installId),
			cleanupPending: false,
		});
		expect(await readWindowsSelection(f.managedRoot)).toMatchObject({ installId: installed.installId });
		await f.expectLaunch(installed);
		await expect(lstat(join(f.appPath, "host"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it.each(["replaced", "absent"])("rejects an approved update if the selected generation is now %s", async (state) => {
		const f = await fixture();
		await f.ensureDesktopInstallation(f.options);
		const expectedWindowsSelection = windowsSelectionSchema.parse(await readDesktopJson(f.selector));
		if (state === "absent") {
			expect(await f.uninstallDesktopInstallation()).toMatchObject({ removed: true });
			expect(await readWindowsSelection(f.managedRoot)).toBeNull();
		} else {
			const next = await f.ensureDesktopInstallation({ ...f.options, expectedWindowsSelection });
			expect(next.installId).not.toBe(expectedWindowsSelection.installId);
			await f.expectLaunch(next);
		}
		const current = await readWindowsSelection(f.managedRoot);
		f.acquireMutation.mockClear();
		f.presentation.install.mockClear();
		// The npm worker supplies the approved predecessor, not a --from candidate or ownership override.
		await expect(
			f.ensureDesktopInstallation({ version: f.options.version, expectedWindowsSelection }),
		).rejects.toMatchObject({ code: "installation_changed" });
		expect(f.download).not.toHaveBeenCalled();
		expect(f.acquireMutation).not.toHaveBeenCalled();
		expect(f.presentation.install).not.toHaveBeenCalled();
		expect(await readWindowsSelection(f.managedRoot)).toEqual(current);
	});

	it("checks the full approved selector, not just the generation ID", async () => {
		const f = await fixture();
		const installed = await f.ensureDesktopInstallation(f.options);
		const selection = windowsSelectionSchema.parse(await readDesktopJson(f.selector));
		await expect(
			f.ensureDesktopInstallation({
				...f.options,
				expectedWindowsSelection: { ...selection, receiptSha256: "0".repeat(64) },
			}),
		).rejects.toMatchObject({ code: "installation_changed" });
		await f.expectLaunch(installed);
	});

	it("rechecks the approved selector under admission before publishing a staged replacement", async () => {
		const f = await fixture();
		await f.ensureDesktopInstallation(f.options);
		const expectedWindowsSelection = windowsSelectionSchema.parse(await readDesktopJson(f.selector));
		const release = vi.fn(async () => {});
		f.presentation.install.mockClear();
		f.acquireMutation.mockImplementationOnce(async () => {
			await f.uninstallDesktopInstallation();
			return release;
		});
		await expect(f.ensureDesktopInstallation({ ...f.options, expectedWindowsSelection })).rejects.toMatchObject({
			code: "installation_changed",
		});
		expect(release).toHaveBeenCalledOnce();
		expect(f.presentation.install).not.toHaveBeenCalled();
		expect(await f.getDesktopInstallationStatus()).toMatchObject({ state: "missing", pending: false });
	});

	it("rejects a hard-linked payload resource at launch even though the file bytes still match", async () => {
		const f = await fixture();
		const installed = await f.ensureDesktopInstallation(f.options);
		await f.expectLaunch(installed);
		const payload = windowsPayloadPath(f.appPath, installed.installId);
		const alias = join(root, "outside.js");
		await link(join(payload, "host/resources/runtime/dist/cli.js"), alias);
		await expect(f.validateDesktopInstallationForLaunch()).rejects.toMatchObject({ code: "invalid_artifact" });
		await rm(alias);
		await f.expectLaunch(installed);
	});

	it.each(["0.9.99", "0.12.8-preview.1"])("rejects a semver downgrade to %s before download", async (version) => {
		const f = await fixture();
		const installed = await f.ensureDesktopInstallation(f.options);
		const selection = await readWindowsSelection(f.managedRoot);
		// npm has already changed the owning CLI. Its own version check must succeed first.
		const owner = { ...f.owner, identity: { ...f.owner.identity, version, buildId: randomUUID() } };
		await writeDesktopJson(join(owner.packageRoot, "dist/build-manifest.json"), owner.identity);
		await writeDesktopJson(join(owner.packageRoot, "package.json"), { name: "quarterdeck", version });
		f.acquireMutation.mockClear();
		await expect(f.ensureDesktopInstallation({ owner, version, replaceOwner: true })).rejects.toMatchObject({
			code: "invalid_version",
			message: expect.stringContaining(installed.version),
		});
		expect(f.download).not.toHaveBeenCalled();
		expect(f.acquireMutation).not.toHaveBeenCalled();
		expect(await readWindowsSelection(f.managedRoot)).toEqual(selection);
	});

	it("repairs the surviving pair's shortcut when rolling back a precommit replacement", async () => {
		const f = await fixture();
		const installed = await f.ensureDesktopInstallation(f.options);
		f.presentation.install.mockClear();
		// Simulate an interruption that prevents immediate rollback of a staged replacement.
		let helper = "";
		f.checkpoint.mockImplementationOnce(async (phase) => {
			expect(phase).toBe("backed_up");
			const { stage } = JSON.parse(await readFile(f.journal, "utf8"));
			helper = join(stage, "mutation-bootstrap.exe");
			await rename(helper, `${helper}.offline`);
			throw new Error("interrupted replacement");
		});
		await expect(f.ensureDesktopInstallation(f.options)).rejects.toThrow("interrupted replacement");
		await rename(`${helper}.offline`, helper);
		expect(await f.ensureDesktopInstallation({ version: installed.version })).toEqual(installed);
		expect(f.presentation.install).toHaveBeenCalledExactlyOnceWith(f.appPath);
		expect(f.download).not.toHaveBeenCalled();
		await f.expectLaunch(installed);
	});

	it("rejects a same-ID selector rewrite while shortcut repair waits for admission", async () => {
		const f = await fixture();
		const installed = await f.ensureDesktopInstallation(f.options);
		f.presentation.install.mockClear();
		const release = vi.fn(async () => {});
		f.acquireMutation.mockImplementationOnce(async () => {
			await writeFile(installed.receiptPath, `${await readFile(installed.receiptPath, "utf8")} `);
			await writeDesktopJson(
				f.selector,
				await createWindowsSelection(f.managedRoot, f.appPath, installed.installId),
			);
			return release;
		});
		await expect(f.ensureDesktopInstallation({ version: installed.version })).rejects.toMatchObject({
			code: "installation_changed",
		});
		expect(f.presentation.install).not.toHaveBeenCalled();
		expect(release).toHaveBeenCalledOnce();
		// It is a valid pair, but not the exact pair admitted by the original request.
		const current = await f.validateDesktopInstallation();
		expect(current.installId).toBe(installed.installId);
		expect(current.windowsSelectorSha256).not.toBe(installed.windowsSelectorSha256);
	});

	it("does not convert a changed committed selection into deferred cleanup", async () => {
		const f = await fixture();
		f.presentation.install.mockImplementationOnce(async () => {
			const selected = windowsSelectionSchema.parse(await readDesktopJson(f.selector));
			await writeDesktopJson(f.selector, { ...selected, hostSha256: "0".repeat(64) });
			throw new Error("presentation interrupted");
		});
		await expect(f.ensureDesktopInstallation(f.options)).rejects.toMatchObject({ code: "installation_changed" });
		expect(await readDesktopJson(f.journal)).toMatchObject({ schemaVersion: 3 });
		expect(await f.getDesktopInstallationStatus()).toMatchObject({ state: "incomplete", pending: true });
	});

	it("requires admission to repair a ready shortcut and rechecks the app under the lease", async () => {
		const f = await fixture();
		const installed = await f.ensureDesktopInstallation(f.options);
		f.presentation.install.mockClear();
		const release = vi.fn(async () => {});
		f.acquireMutation.mockImplementationOnce(async () => {
			const payload = windowsPayloadPath(f.appPath, installed.installId);
			await writeFile(join(payload, "host/resources/app.asar"), "changed during admission");
			return release;
		});
		await expect(f.ensureDesktopInstallation({ version: f.options.version })).rejects.toMatchObject({
			code: "installation_changed",
		});
		expect(f.presentation.install).not.toHaveBeenCalled();
		expect(release).toHaveBeenCalledOnce();
		expect(f.download).not.toHaveBeenCalled();
	});

	it.each(["repair", "uninstall"])(
		"does not %s a same-build replacement admitted by another installer",
		async (action) => {
			const f = await fixture();
			const installed = await f.ensureDesktopInstallation(f.options);
			let replacementId: string | undefined;
			f.acquireMutation.mockImplementationOnce(async () => {
				const replacement = await f.ensureDesktopInstallation(f.options);
				replacementId = replacement.installId;
				f.presentation.install.mockClear();
				return async () => {};
			});
			await expect(
				action === "repair"
					? f.ensureDesktopInstallation({ version: installed.version })
					: f.uninstallDesktopInstallation(),
			).rejects.toMatchObject({ code: "installation_changed" });
			expect(replacementId).not.toBe(installed.installId);
			expect((await f.validateDesktopInstallationForLaunch()).installId).toBe(replacementId);
			expect(f.presentation.install).not.toHaveBeenCalled();
			expect(f.presentation.uninstall).not.toHaveBeenCalled();
		},
	);

	it("retains the exact pending presentation when an occupied retired generation refuses uninstall", async () => {
		const f = await fixture();
		const previous = await f.ensureDesktopInstallation(f.options);
		f.presentation.install.mockRejectedValueOnce(new Error("unrelated shortcut"));
		const selected = await f.ensureDesktopInstallation(f.options);
		const intent = await readDesktopJson(f.journal);
		const acquire = f.acquireMutation.getMockImplementation();
		if (!acquire) throw new Error("Missing fixture admission");
		f.acquireMutation.mockImplementation(async (helper, lock) => {
			if (lock.endsWith(`generation-${previous.installId}.lock`)) throw new Error("retired generation busy");
			return acquire(helper, lock);
		});
		await expect(f.uninstallDesktopInstallation()).rejects.toThrow("retired generation busy");
		expect(await readDesktopJson(f.journal)).toEqual(intent);
		expect(await f.getDesktopInstallationStatus()).toMatchObject({ pending: true });
		expect((await readWindowsSelection(f.managedRoot))?.installId).toBe(selected.installId);
		f.acquireMutation.mockImplementation(acquire);
		expect(await f.uninstallDesktopInstallation()).toMatchObject({ removed: true });
		await expect(lstat(f.journal)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("uninstalls a committed pair even if an unrelated shortcut prevented publication", async () => {
		const f = await fixture();
		f.presentation.install.mockRejectedValue(new Error("unrelated shortcut"));
		const installed = await f.ensureDesktopInstallation(f.options);
		expect(installed.cleanupPending).toBe(true);
		expect(await readWindowsSelection(f.managedRoot)).toMatchObject({ installId: installed.installId });
		expect(await readDesktopJson(f.journal)).toMatchObject({
			schemaVersion: 3,
			newSelector: { installId: installed.installId },
		});
		const marker = join(f.managedRoot, "admission.lock.launch-synthetic");
		await writeFile(marker, "retain marker");
		expect(await f.uninstallDesktopInstallation()).toMatchObject({ removed: true });
		expect(f.presentation.install).toHaveBeenCalledOnce();
		expect(f.presentation.uninstall).toHaveBeenCalledOnce();
		expect(await readFile(marker, "utf8")).toBe("retain marker");
		expect(await f.getDesktopInstallationStatus()).toMatchObject({ state: "missing", pending: false });
	});

	it("repairs an interrupted shortcut removal once, before releasing admission", async () => {
		const f = await fixture();
		const installed = await f.ensureDesktopInstallation(f.options);
		f.presentation.uninstall.mockRejectedValueOnce(new Error("interrupted shortcut removal"));
		// Interrupt immediate rollback as well, leaving a real pending uninstall for the repair path.
		f.presentation.install.mockRejectedValueOnce(new Error("interrupted rollback"));
		await expect(f.uninstallDesktopInstallation()).rejects.toThrow("interrupted shortcut removal");
		expect(await readDesktopJson(f.journal)).toMatchObject({ schemaVersion: 3, newReceipt: null });
		f.presentation.install.mockClear();
		const release = vi.fn(async () => {});
		f.acquireMutation.mockResolvedValueOnce(release);
		expect(await f.ensureDesktopInstallation({ version: installed.version })).toEqual(installed);
		expect(f.presentation.install).toHaveBeenCalledOnce();
		expect(f.presentation.install).toHaveBeenCalledBefore(release);
		await f.expectLaunch(installed);
		expect(f.download).not.toHaveBeenCalled();
	});

	it.each(["repair", "uninstall"])(
		"retains an unrelated receipt alongside a pending journal during %s",
		async (action) => {
			const f = await fixture();
			f.presentation.install.mockRejectedValueOnce(new Error("interrupted"));
			const installed = await f.ensureDesktopInstallation(f.options);
			const receipt = JSON.parse(await readFile(installed.receiptPath, "utf8"));
			const unrelated = JSON.stringify({ ...receipt, installId: randomUUID() });
			await writeFile(installed.receiptPath, unrelated);
			const journal = await readFile(f.journal, "utf8");
			f.presentation.install.mockClear();
			await expect(
				action === "repair"
					? f.ensureDesktopInstallation({ version: installed.version })
					: f.uninstallDesktopInstallation(),
			).rejects.toMatchObject({ code: "installation_changed" });
			expect(await readFile(installed.receiptPath, "utf8")).toBe(unrelated);
			expect(await readFile(f.journal, "utf8")).toBe(journal);
			expect(f.presentation.install).not.toHaveBeenCalled();
			expect(f.presentation.uninstall).not.toHaveBeenCalled();
		},
	);

	it.each(["staged", "cleanupStaged", "windowsCleanup"])(
		"keeps the original legacy receipt after interrupted rollback at %s",
		async (phase) => {
			const f = await fixture();
			const oldReceipt = await seedLegacy(f);
			const { id, stage } = await createStage(f.appPath);
			// Identical bytes are not evidence of promotion if rollback already consumed the stage.
			const candidate = join(stage, "Quarterdeck.app");
			await cp(f.appPath, candidate, { recursive: true });
			const directory = await lstat(candidate);
			if (phase !== "staged") await rm(candidate, { recursive: true });
			const helper = join(stage, "mutation-bootstrap.exe");
			await cp(join(f.appPath, "host/resources/runtime/installation-admission.exe"), helper);
			const { dev, ino } = await lstat(helper);
			await writeDesktopJson(f.journal, {
				schemaVersion: 1,
				id,
				stage,
				oldReceipt,
				newReceipt: { ...oldReceipt, installId: randomUUID() },
				...(phase === "cleanupStaged" ? { cleanupStaged: { dev: directory.dev, ino: directory.ino } } : {}),
				...(phase === "windowsCleanup" ? { windowsCleanup: { cleanupStaged: "f".repeat(64) } } : {}),
				bootstrap: { dev, ino, sha256: await desktopFileSha256(helper) },
			});
			// Stop at the subsequent migration, after recovery has released the legacy lease.
			f.acquireMutation.mockResolvedValueOnce(async () => {}).mockRejectedValueOnce(new Error("stop migration"));
			await expect(f.ensureDesktopInstallation(f.options)).rejects.toThrow("stop migration");
			expect(await readDesktopJson(f.selector)).toEqual(oldReceipt);
			expect((await f.validateDesktopInstallationForLaunch()).installId).toBe(oldReceipt.installId);
			await expect(lstat(stage)).rejects.toMatchObject({ code: "ENOENT" });
		},
	);

	it.each(["legacy", "selected", "payload"])(
		"repairs a genuinely absent Windows %s without allowing launch during absence",
		async (kind) => {
			const f = await fixture();
			if (kind === "legacy") await seedLegacy(f);
			else await f.ensureDesktopInstallation(f.options);
			const selected = await readWindowsSelection(f.managedRoot);
			const removed = kind === "payload" && selected ? windowsPayloadPath(f.appPath, selected.installId) : f.appPath;
			await rm(removed, { recursive: true });
			await expect(f.validateDesktopInstallationForLaunch()).rejects.toThrow();
			const installed = await f.ensureDesktopInstallation(f.options);
			expect(installed.installId).not.toBe(selected?.installId);
			expect(installed.windowsSelectorSha256).toBe(await desktopFileSha256(f.selector));
			await f.expectLaunch(installed);
		},
	);

	it("recovers an interrupted missing-payload uninstall without reopening a missing build", async () => {
		const f = await fixture();
		const installed = await f.ensureDesktopInstallation(f.options);
		await rm(windowsPayloadPath(f.appPath, installed.installId), { recursive: true });
		f.presentation.uninstall.mockRejectedValueOnce(new Error("interrupted removal"));
		await expect(f.uninstallDesktopInstallation()).rejects.toThrow("interrupted removal");
		expect(await readDesktopJson(f.journal)).toMatchObject({ schemaVersion: 4 });
		expect(await f.getDesktopInstallationStatus()).toMatchObject({ pending: true });
		await f.uninstallDesktopInstallation();
		expect(await f.getDesktopInstallationStatus()).toMatchObject({ state: "missing", pending: false });
	});

	it("binds the pre-build link to verified absence, legacy or selector bytes through exclusive admission", async () => {
		const f = await fixture();
		await seedLegacy(f);
		const expectedWindowsLinkPredecessor = `legacy:${await desktopFileSha256(f.selector)}`;
		await expect(
			f.ensureDesktopInstallation({ ...f.options, expectedWindowsLinkPredecessor: "absent" }),
		).rejects.toMatchObject({ code: "installation_changed" });
		const installed = await f.ensureDesktopInstallation({ ...f.options, expectedWindowsLinkPredecessor });
		await expect(f.ensureDesktopInstallation({ ...f.options, expectedWindowsLinkPredecessor })).rejects.toMatchObject(
			{ code: "installation_changed" },
		);
		const selected = `selector:${await desktopFileSha256(f.selector)}`;
		f.acquireMutation.mockImplementationOnce(async () => {
			await rm(f.selector);
			return async () => {};
		});
		await expect(
			f.ensureDesktopInstallation({ ...f.options, expectedWindowsLinkPredecessor: selected }),
		).rejects.toMatchObject({ code: "installation_changed" });
		expect(await readDesktopJson(installed.receiptPath)).toMatchObject({ installId: installed.installId });
		await expect(lstat(f.journal)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("refuses a transaction from another owner that appeared during admission", async () => {
		const f = await fixture();
		f.presentation.install.mockRejectedValueOnce(new Error("interrupted"));
		await f.ensureDesktopInstallation(f.options);
		const journal = JSON.parse(await readFile(f.journal, "utf8"));
		journal.newReceipt.owner.prefix = join(root, "other-prefix");
		await rm(f.journal);
		f.presentation.install.mockClear();
		f.acquireMutation.mockImplementationOnce(async () => {
			await writeFile(f.journal, JSON.stringify(journal));
			return async () => {};
		});
		await expect(f.ensureDesktopInstallation(f.options)).rejects.toMatchObject({ code: "owner_conflict" });
		expect(await readFile(f.journal, "utf8")).toBe(JSON.stringify(journal));
		expect(f.presentation.install).not.toHaveBeenCalled();
	});

	it("retains an unexpected backup in a first-install stage", async () => {
		const f = await fixture();
		f.presentation.install.mockRejectedValueOnce(new Error("interrupted"));
		await f.ensureDesktopInstallation(f.options);
		const journal = JSON.parse(await readFile(f.journal, "utf8"));
		const backup = join(journal.stage, "backup.app");
		await cp(f.appPath, backup, { recursive: true });
		await writeFile(join(backup, "unrelated.txt"), "preserve");
		await expect(f.ensureDesktopInstallation({ version: f.options.version })).rejects.toMatchObject({
			code: "installation_changed",
		});
		expect(await readFile(join(backup, "unrelated.txt"), "utf8")).toBe("preserve");
	});

	it.skipIf(process.getuid?.() === 0)(
		"does not delete a matching app through a redirected Programs directory",
		async () => {
			const f = await fixture();
			const installed = await f.ensureDesktopInstallation(f.options);
			const parent = dirname(f.appPath);
			const moved = join(root, "moved");
			await rename(parent, moved);
			await symlink(moved, parent, "junction");
			f.acquireMutation.mockClear();
			await expect(f.uninstallDesktopInstallation()).rejects.toMatchObject({ code: "installation_changed" });
			expect(f.acquireMutation).not.toHaveBeenCalled();
			expect(JSON.parse(await readFile(installed.receiptPath, "utf8")).installId).toBe(installed.installId);
			expect(await readFile(join(moved, "Quarterdeck/Quarterdeck.exe"))).toEqual(
				await readFile(join(f.options.from, "Quarterdeck.exe")),
			);
		},
	);
});
