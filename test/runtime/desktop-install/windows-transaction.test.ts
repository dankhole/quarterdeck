import { randomUUID } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktopResourcePathsForPlatform } from "../../../desktop/scripts/desktop-resource-paths.mjs";
import * as privateStorage from "../../../src/core/private-directory.js";
import { createDesktopInstallationService } from "../../../src/desktop-install/index.js";
import * as transactionStorage from "../../../src/desktop-install/private-directory.js";
import { desktopApplicationBundleId } from "../../../src/desktop-install/receipt.js";
import { writeDesktopStageOwner } from "../../../src/desktop-install/staging.js";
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
	const files: Record<string, string | Buffer> = {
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
	const appPath = join(root, "Programs/Quarterdeck");
	const service = createDesktopInstallationService({
		...dependencies,
		appPath,
		platform: "win32",
		arch: "x64",
		presentation,
	});
	return {
		...service,
		...dependencies,
		appPath,
		presentation,
		options: { version: identity.version, from: source },
		journal: join(dependencies.managedRoot, "transaction.json"),
	};
}

async function createStage(appPath: string) {
	const id = randomUUID();
	const stage = join(dirname(appPath), `.Quarterdeck-install-${id}`);
	await mkdir(stage, { recursive: true, mode: 0o700 });
	return { id, stage };
}

describe("Windows installer staging", () => {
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
	it("requires admission to repair a ready shortcut and rechecks the app under the lease", async () => {
		const f = await fixture();
		await f.ensureDesktopInstallation(f.options);
		f.presentation.install.mockClear();
		const release = vi.fn(async () => {});
		f.acquireMutation.mockImplementationOnce(async () => {
			await writeFile(join(f.appPath, "host/resources/app.asar"), "changed during admission");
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
			const receipt = JSON.parse(await readFile(installed.receiptPath, "utf8"));
			const replacement = JSON.stringify({ ...receipt, installId: randomUUID() });
			f.presentation.install.mockClear();
			f.acquireMutation.mockImplementationOnce(async () => {
				await writeFile(installed.receiptPath, replacement);
				return async () => {};
			});
			await expect(
				action === "repair"
					? f.ensureDesktopInstallation({ version: installed.version })
					: f.uninstallDesktopInstallation(),
			).rejects.toMatchObject({ code: "installation_changed" });
			expect(await readFile(installed.receiptPath, "utf8")).toBe(replacement);
			expect(f.presentation.install).not.toHaveBeenCalled();
			expect(f.presentation.uninstall).not.toHaveBeenCalled();
		},
	);

	it("uninstalls a committed pair even if an unrelated shortcut prevented publication", async () => {
		const f = await fixture();
		f.presentation.install.mockRejectedValue(new Error("unrelated shortcut"));
		const installed = await f.ensureDesktopInstallation(f.options);
		expect(installed.cleanupPending).toBe(true);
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
		await expect(f.uninstallDesktopInstallation()).rejects.toThrow("interrupted shortcut removal");
		f.presentation.install.mockClear();
		const release = vi.fn(async () => {});
		f.acquireMutation.mockResolvedValueOnce(release);
		expect(await f.ensureDesktopInstallation({ version: f.options.version })).toEqual(installed);
		expect(f.presentation.install).toHaveBeenCalledOnce();
		expect(f.presentation.install).toHaveBeenCalledBefore(release);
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

	it("keeps the original receipt if the same bytes were staged but never promoted", async () => {
		const f = await fixture();
		const installed = await f.ensureDesktopInstallation(f.options);
		f.presentation.install.mockRejectedValueOnce(new Error("interrupted"));
		const replacement = await f.ensureDesktopInstallation(f.options);
		const journal = JSON.parse(await readFile(f.journal, "utf8"));
		// Reconstruct the durable state just after journal publication, before either rename.
		await rename(f.appPath, join(journal.stage, "Quarterdeck.app"));
		await rename(join(journal.stage, "backup.app"), f.appPath);
		await writeFile(installed.receiptPath, JSON.stringify(journal.oldReceipt));
		expect(replacement.installId).not.toBe(installed.installId);
		expect(await f.ensureDesktopInstallation({ version: installed.version })).toEqual(installed);
	});

	it("refuses a transaction from another owner that appeared during admission", async () => {
		const f = await fixture();
		f.presentation.install.mockRejectedValueOnce(new Error("interrupted"));
		const installed = await f.ensureDesktopInstallation(f.options);
		const journal = JSON.parse(await readFile(f.journal, "utf8"));
		journal.newReceipt.owner.prefix = join(root, "other-prefix");
		await rm(f.journal);
		await rm(installed.receiptPath);
		f.presentation.install.mockClear();
		f.acquireMutation.mockImplementationOnce(async () => {
			await writeFile(installed.receiptPath, JSON.stringify(journal.newReceipt));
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
			await expect(readFile(join(moved, "Quarterdeck/Quarterdeck.exe"))).resolves.toHaveLength(70);
		},
	);
});
