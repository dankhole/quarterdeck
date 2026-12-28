import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktopResourcePathsForPlatform } from "../../../desktop/scripts/desktop-resource-paths.mjs";
import {
	desktopAppTreeSha256,
	desktopFileSha256,
	desktopPhysicalFileSystem as fs,
	readDesktopJson,
} from "../../../src/desktop-install/files.js";
import { createDesktopInstallationService } from "../../../src/desktop-install/index.js";
import { desktopContainerName } from "../../../src/desktop-install/metadata.js";
import * as storage from "../../../src/desktop-install/private-directory.js";
import {
	desktopApplicationBundleId,
	type ManagedDesktopInstallationReceipt,
} from "../../../src/desktop-install/receipt.js";
import { writeDesktopStageOwner } from "../../../src/desktop-install/staging.js";
import { desktopPathExists, writeDesktopJson } from "../../../src/desktop-install/transaction-files.js";
import { activateWindowsGeneration } from "../../../src/desktop-install/windows-activation.js";
import {
	journalPath,
	retainedHelper,
	selectorPath,
	stagePath,
} from "../../../src/desktop-install/windows-activation-journal.js";
import {
	missingWindowsUninstallBootstrap,
	readMissingWindowsInstallation,
	readMissingWindowsIntent,
	recoverMissingWindowsInstallation,
	removeMissingWindowsInstallation,
} from "../../../src/desktop-install/windows-missing-installation.js";
import {
	readWindowsSelection,
	selectedWindowsReceipt,
	type WindowsInstallationContext,
	windowsPayloadPath,
	windowsReceiptPath,
} from "../../../src/desktop-install/windows-selection.js";
import { createInstallerDependencies } from "./fixture.js";

let home: string;
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "quarterdeck-missing-"));
	vi.spyOn(storage, "assertDesktopPrivateDirectory").mockResolvedValue();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await rm(home, { recursive: true, force: true });
});

const dispatcher = "non-executable Quarterdeck-Windows-Selector-v3 Quarterdeck-Windows-Forward-Selector-SHA256-v1";
async function fixture(layout: "legacy" | "public" | "payload" = "payload") {
	const { dependencies } = await createInstallerDependencies(home);
	const { owner, managedRoot: root } = dependencies;
	const appPath = join(home, "Programs", "Quarterdeck");
	const release = vi.fn(async () => {});
	const acquireMutation = vi.fn(async (_helper: string, _lock: string) => release);
	const presentation = { install: vi.fn(async () => {}), uninstall: vi.fn(async (_helper: string) => {}) };
	const ctx: WindowsInstallationContext = {
		root,
		appPath,
		dependencies: { ...dependencies, platform: "win32", arch: "x64", appPath, acquireMutation, presentation },
	};
	await mkdir(root, { mode: 0o700 });
	const admission = join(root, "admission.lock");
	await writeFile(admission, "permanent");
	// Synthetic verified-preparation boundary. Nothing in this fixture can be executed.
	async function candidate() {
		const id = randomUUID();
		const stage = stagePath(appPath, id);
		const stagedApp = join(stage, "Quarterdeck.app");
		const bootstrap = join(stagedApp, "host/resources/runtime/installation-admission.exe");
		await mkdir(dirname(bootstrap), { recursive: true, mode: 0o700 });
		await writeDesktopStageOwner(stage, id, appPath, owner, dependencies.stageIdentity);
		await writeFile(bootstrap, dispatcher);
		await writeFile(join(stagedApp, "Quarterdeck.exe"), dispatcher);
		await writeFile(join(stagedApp, "host/Quarterdeck.exe"), "host");
		const asar = join(stagedApp, "host/resources/app.asar");
		await writeFile(asar, "asar");
		const receipt: ManagedDesktopInstallationReceipt = {
			schemaVersion: 2,
			managedBy: "quarterdeck-npm",
			installId: randomUUID(),
			version: owner.identity.version,
			arch: "x64",
			source: "local",
			distributionMode: "local",
			appPath,
			bundleId: desktopApplicationBundleId,
			buildId: owner.identity.buildId,
			appAsarSha256: await desktopFileSha256(asar),
			appTreeSha256: await desktopAppTreeSha256(stagedApp, "win32"),
			windowsLauncherSha256: await desktopFileSha256(bootstrap),
			desktopLaunchProtocolVersion: 1,
			updatesEnabled: false,
			owner,
			signing: { verified: false, teamId: null },
			release: null,
		};
		await writeDesktopJson(join(stage, "receipt.json"), receipt);
		return { stage, stagedApp, bootstrap, receipt };
	}
	const initial = await candidate();
	const { receipt } = initial;
	const payload = windowsPayloadPath(appPath, receipt.installId);
	const selector = selectorPath(ctx);
	const record = layout === "legacy" ? selector : windowsReceiptPath(root, receipt.installId);
	const lock = join(root, `generation-${receipt.installId}.lock`);
	if (layout === "legacy") {
		delete receipt.windowsLauncherSha256;
		await writeDesktopJson(selector, receipt);
		await rm(initial.stage, { recursive: true });
	} else {
		await activateWindowsGeneration(ctx, initial.stage, initial, null, null);
		await writeFile(lock, "permanent");
		await rm(layout === "public" ? appPath : payload, { recursive: true });
	}
	async function inspect() {
		const missing = await readMissingWindowsInstallation(ctx);
		if (!missing) throw new Error("expected a missing installation");
		return missing;
	}
	const recover = async () => recoverMissingWindowsInstallation(ctx, await readMissingWindowsIntent(ctx), owner);
	return {
		ctx,
		root,
		appPath,
		owner,
		receipt,
		selector,
		record,
		admission,
		lock,
		payload,
		candidate,
		presentation,
		acquireMutation,
		release,
		inspect,
		recover,
		journal: journalPath(ctx),
	};
}

describe("verified lost Windows installations under selector admission", () => {
	it.each(["legacy", "public", "payload"] as const)(
		"removes only proven %s remnants before fresh activation",
		async (layout) => {
			const f = await fixture(layout);
			const before = await f.inspect();
			const prepared = await f.candidate();
			await removeMissingWindowsInstallation(f.ctx, before, f.owner, prepared);
			if (layout === "legacy") expect(f.acquireMutation).not.toHaveBeenCalled();
			else {
				expect(f.acquireMutation).toHaveBeenCalledWith(prepared.bootstrap, f.lock);
				expect(f.presentation.uninstall).toHaveBeenCalledBefore(f.release);
				expect(await readFile(f.lock, "utf8")).toBe("permanent");
			}
			for (const path of [f.selector, f.record, f.journal, f.appPath])
				expect(await desktopPathExists(path)).toBe(false);
			expect(await readFile(f.admission, "utf8")).toBe("permanent");
			await activateWindowsGeneration(f.ctx, prepared.stage, prepared, null, null);
			const selected = await readWindowsSelection(f.root);
			if (!selected) throw new Error("expected the new selection");
			expect(await selectedWindowsReceipt(f.root, f.appPath, selected)).toEqual(prepared.receipt);
			expect(await readMissingWindowsInstallation(f.ctx)).toBeNull();
		},
	);

	it("can uninstall with a surviving verified dispatcher and no staged app or download", async () => {
		const f = await fixture();
		await rm(dirname(f.payload), { recursive: true });
		const missing = await f.inspect();
		const helper = await missingWindowsUninstallBootstrap(f.ctx, missing);
		expect(helper).toBe(join(f.appPath, "Quarterdeck.exe"));
		await removeMissingWindowsInstallation(f.ctx, missing, f.owner);
		expect(f.acquireMutation).toHaveBeenCalledWith(helper, f.lock);
		expect(f.presentation.uninstall).toHaveBeenCalledOnce();
		expect(f.ctx.dependencies.download).not.toHaveBeenCalled();
		for (const path of [f.selector, f.record, f.journal, f.appPath])
			expect(await desktopPathExists(path)).toBe(false);
	});

	it("keeps launch strict and obtains both leases again on a service-level uninstall retry", async () => {
		const f = await fixture();
		const service = createDesktopInstallationService(f.ctx.dependencies);
		await expect(service.validateDesktopInstallationForLaunch()).rejects.toThrow();
		expect(f.acquireMutation).not.toHaveBeenCalled();
		f.presentation.uninstall.mockRejectedValueOnce(new Error("interruption"));
		await expect(service.uninstallDesktopInstallation()).rejects.toThrow("interruption");
		const intent = await readMissingWindowsIntent(f.ctx);
		await service.uninstallDesktopInstallation();
		const helper = join(f.appPath, "Quarterdeck.exe");
		expect(f.acquireMutation.mock.calls).toEqual([
			[helper, f.admission],
			[helper, f.lock],
			[retainedHelper(intent.stage), f.admission],
			[retainedHelper(intent.stage), f.lock],
		]);
		expect(f.release).toHaveBeenCalledTimes(4);
		expect(await service.getDesktopInstallationStatus()).toMatchObject({ state: "missing", pending: false });
	});

	it("does not remove verified metadata when the staged repair lacks headroom", async () => {
		const f = await fixture("public");
		const candidate = await f.candidate();
		const stats = await fs.statfs(home, { bigint: true });
		vi.spyOn(fs, "statfs").mockResolvedValue({ ...stats, bavail: 0n });
		await expect(removeMissingWindowsInstallation(f.ctx, await f.inspect(), f.owner, candidate)).rejects.toThrow(
			"1 GiB",
		);
		expect(await readDesktopJson(f.record)).toEqual(f.receipt);
		expect(await desktopPathExists(f.journal)).toBe(false);
	});

	it("never infers a native helper from an absent public root", async () => {
		const f = await fixture("public");
		await expect(removeMissingWindowsInstallation(f.ctx, await f.inspect(), f.owner)).rejects.toMatchObject({
			code: "incomplete_installation",
		});
		expect(f.acquireMutation).not.toHaveBeenCalled();
		expect(await desktopPathExists(f.selector)).toBe(true);
	});

	it("rechecks the staged candidate after generation admission before authorizing removal", async () => {
		const f = await fixture();
		const candidate = await f.candidate();
		f.acquireMutation.mockImplementationOnce(async () => {
			await writeFile(join(candidate.stagedApp, "host/resources/app.asar"), "changed");
			return f.release;
		});
		await expect(removeMissingWindowsInstallation(f.ctx, await f.inspect(), f.owner, candidate)).rejects.toThrow();
		expect(f.release).toHaveBeenCalledOnce();
		expect(await readDesktopJson(f.record)).toEqual(f.receipt);
		expect(await desktopPathExists(f.journal)).toBe(false);
	});

	it.each(["busy", "evidence", "race", "owner"])("refuses %s before publishing removal", async (fault) => {
		const f = await fixture();
		const missing = await f.inspect();
		if (fault === "busy") f.acquireMutation.mockRejectedValueOnce(new Error("generation in use"));
		if (fault === "evidence") await writeFile(`${f.lock}.launch-{${randomUUID().toUpperCase()}}`, "retain");
		if (fault === "race")
			f.acquireMutation.mockImplementationOnce(async () => {
				await mkdir(f.payload);
				return f.release;
			});
		if (fault === "owner")
			await writeDesktopJson(join(f.owner.packageRoot, "dist/build-manifest.json"), {
				...f.owner.identity,
				buildId: randomUUID(),
			});
		await expect(removeMissingWindowsInstallation(f.ctx, missing, f.owner)).rejects.toThrow();
		expect(await desktopPathExists(f.journal)).toBe(false);
		expect(f.presentation.uninstall).not.toHaveBeenCalled();
		expect(await readDesktopJson(f.record)).toEqual(f.receipt);
		expect(await desktopPathExists(f.selector)).toBe(true);
		if (fault !== "busy") expect(f.release).toHaveBeenCalledOnce();
	});

	it.each([
		"occupied",
		"watcher",
		"dispatcher",
		"hardlink",
		"junction",
		"receipt",
		"manifest",
		"metadata",
		"generation",
		"retired",
		"versions",
	])("retains %s rather than treating damage as absence", async (fault) => {
		const f = await fixture();
		const original = await f.inspect();
		if (fault === "occupied") await mkdir(f.payload);
		if (fault === "watcher") await rm(join(f.appPath, "Quarterdeck-watch.exe"));
		if (fault === "dispatcher") await writeFile(join(f.appPath, "Quarterdeck.exe"), `${dispatcher} changed`);
		if (fault === "hardlink") await link(f.record, join(home, "alias"));
		if (fault === "junction") await symlink(f.root, f.payload, "junction");
		if (fault === "receipt") await writeFile(f.record, JSON.stringify(f.receipt));
		if (fault === "manifest") await writeFile(join(dirname(f.record), "release-manifest.json"), "foreign");
		if (fault === "metadata") await writeFile(join(dirname(f.record), "unrelated"), "foreign");
		if (fault === "generation") await mkdir(join(f.root, "generations", randomUUID()));
		if (fault === "retired") {
			await mkdir(join(f.root, "retired"));
			await writeFile(join(f.root, "retired", `${randomUUID()}.json`), "retain");
		}
		if (fault === "versions") await mkdir(join(f.appPath, "versions", randomUUID()));
		await expect(removeMissingWindowsInstallation(f.ctx, original, f.owner)).rejects.toThrow();
		expect(f.acquireMutation).not.toHaveBeenCalled();
		expect(await desktopPathExists(f.journal)).toBe(false);
		expect(await desktopPathExists(f.record)).toBe(true);
		expect(await desktopPathExists(f.selector)).toBe(true);
	});

	it.each(["backed_up", "receipt_committed", "cleanup_authorized"] as const)(
		"re-enters removal after %s with the retained helper and the original generation lock",
		async (phase) => {
			const f = await fixture();
			const candidate = await f.candidate();
			f.ctx.dependencies.checkpoint = async (current) => {
				if (current === phase) throw new Error("interruption");
			};
			await expect(removeMissingWindowsInstallation(f.ctx, await f.inspect(), f.owner, candidate)).rejects.toThrow(
				"interruption",
			);
			delete f.ctx.dependencies.checkpoint;
			expect(await desktopPathExists(f.selector)).toBe(phase === "backed_up");
			const pending = await readMissingWindowsIntent(f.ctx);
			await rm(candidate.stage, { recursive: true });
			if (phase === "cleanup_authorized") await rm(join(f.appPath, "Quarterdeck-watch.exe"));
			await f.recover();
			expect(f.acquireMutation).toHaveBeenLastCalledWith(retainedHelper(pending.stage), f.lock);
			expect(f.release).toHaveBeenCalledTimes(2);
			for (const path of [pending.stage, f.journal, f.appPath, f.record, f.selector])
				expect(await desktopPathExists(path)).toBe(false);
		},
	);

	it.each(["helper", "stage", "journal", "resurrected", "replaced", "added"])(
		"retains evidence when %s changes during interrupted cleanup",
		async (fault) => {
			const f = await fixture();
			f.presentation.uninstall.mockRejectedValueOnce(new Error("interruption"));
			await expect(removeMissingWindowsInstallation(f.ctx, await f.inspect(), f.owner)).rejects.toThrow(
				"interruption",
			);
			const intent = await readMissingWindowsIntent(f.ctx);
			if (fault === "helper") await writeFile(retainedHelper(intent.stage), `${dispatcher} altered`);
			if (fault === "stage") await writeFile(join(intent.stage, "foreign"), "retain");
			if (fault === "journal") await writeDesktopJson(f.journal, { ...intent, authorized: [] });
			if (fault === "resurrected") await writeDesktopJson(f.selector, intent.previousSelector);
			if (fault === "replaced") {
				await rename(f.record, join(home, "original"));
				await writeDesktopJson(f.record, f.receipt);
			}
			if (fault === "added") await writeFile(join(f.appPath, "foreign"), "retain");
			await expect(f.recover()).rejects.toThrow();
			expect(f.presentation.uninstall).toHaveBeenCalledOnce();
			for (const path of [f.record, f.journal, f.appPath, intent.stage])
				expect(await desktopPathExists(path)).toBe(true);
		},
	);

	it("binds missing legacy release proof to the owner, manifest bytes and archive", async () => {
		const f = await fixture("legacy");
		const proof = join(f.root, "release-manifest.json");
		const hash = "a".repeat(64);
		const name = desktopContainerName(f.receipt.version, f.receipt.arch, "win32");
		const manifest = {
			...f.owner.identity,
			platform: "win32",
			arch: "x64",
			desktopLaunchProtocolVersion: 1,
			distribution: "windows-unsigned",
			distributionMode: "windows-unsigned",
			signedDistribution: false,
			expectedTeamId: null,
			updateAuthority: "npm",
			channel: "stable",
			electronVersion: "44.5.1",
			nodeVersion: "22.22.2",
			nodeAbi: "127",
			runtimeLockSha256: hash,
			nodeArchive: { filename: "node.zip", sha256: hash },
			nativeAdmission: { schemaVersion: 1, bootstrapSha256: hash, hostSha256: hash },
			fuses: {
				RunAsNode: false,
				EnableNodeOptionsEnvironmentVariable: false,
				EnableNodeCliInspectArguments: false,
				EnableCookieEncryption: true,
				EnableEmbeddedAsarIntegrityValidation: true,
				OnlyLoadAppFromAsar: true,
				GrantFileProtocolExtraPrivileges: false,
			},
			checksums: Object.fromEntries(
				desktopResourcePathsForPlatform("win32", { legacyAdmissionIsolation: true }).map((key) => [
					key,
					key === "app.asar" ? f.receipt.appAsarSha256 : hash,
				]),
			),
			artifacts: [{ path: name, bytes: 100, sha256: hash }],
		};
		await writeDesktopJson(proof, manifest);
		const receipt = {
			...f.receipt,
			source: "release",
			distributionMode: "windows-unsigned",
			release: {
				sourceSha: manifest.sourceSha,
				manifestSha256: await desktopFileSha256(proof),
				containerName: name,
				containerSha256: hash,
			},
		};
		await writeDesktopJson(f.selector, { ...receipt, windowsAdmissionIsolationSha256: hash });
		await expect(f.inspect()).rejects.toThrow();
		await writeDesktopJson(f.selector, {
			...receipt,
			release: { ...receipt.release, containerSha256: "b".repeat(64) },
		});
		await expect(f.inspect()).rejects.toThrow();
		await writeDesktopJson(f.selector, receipt);
		const missing = await f.inspect();
		await writeFile(proof, JSON.stringify(manifest));
		await expect(removeMissingWindowsInstallation(f.ctx, missing, f.owner, await f.candidate())).rejects.toThrow();
		expect(await desktopPathExists(f.selector)).toBe(true);
		expect(await desktopPathExists(proof)).toBe(true);
		await writeDesktopJson(proof, manifest);
		await removeMissingWindowsInstallation(f.ctx, await f.inspect(), f.owner, await f.candidate());
		expect(await desktopPathExists(proof)).toBe(false);
		expect(await desktopPathExists(f.selector)).toBe(false);
	});
});
