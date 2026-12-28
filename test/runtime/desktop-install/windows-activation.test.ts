import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktopResourcePathsForPlatform } from "../../../desktop/scripts/desktop-resource-paths.mjs";
import { desktopAppTreeSha256, desktopFileSha256, readDesktopJson } from "../../../src/desktop-install/files.js";
import { type DesktopReleaseManifest, desktopContainerName } from "../../../src/desktop-install/metadata.js";
import * as storage from "../../../src/desktop-install/private-directory.js";
import {
	desktopApplicationBundleId,
	type ManagedDesktopInstallationReceipt,
} from "../../../src/desktop-install/receipt.js";
import * as staging from "../../../src/desktop-install/staging.js";
import { desktopPathExists, writeDesktopJson } from "../../../src/desktop-install/transaction-files.js";
import {
	activateWindowsGeneration,
	recoverWindowsActivation,
	uninstallWindowsGeneration,
	windowsActivationJournalSchema,
} from "../../../src/desktop-install/windows-activation.js";
import { stageGeneration } from "../../../src/desktop-install/windows-activation-files.js";
import { prepareIntent } from "../../../src/desktop-install/windows-activation-journal.js";
import {
	readWindowsSelection,
	type WindowsInstallationContext,
	windowsIsolationDigest,
	windowsPayloadPath,
	windowsReceiptPath,
} from "../../../src/desktop-install/windows-selection.js";
import { createInstallerDependencies } from "./fixture.js";

let home: string;
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "quarterdeck-activation-"));
	vi.spyOn(storage, "assertDesktopPrivateDirectory").mockResolvedValue();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await rm(home, { recursive: true, force: true });
});

const earlyDispatcher = "Quarterdeck-Windows-Selector-v3";
const dispatcher = `${earlyDispatcher} Quarterdeck-Windows-Forward-Selector-SHA256-v1`;

async function release(root: string, receipt: ManagedDesktopInstallationReceipt, receiptPath: string) {
	const path = join(root, "release-manifest.json");
	const digest = "a".repeat(64);
	const name = desktopContainerName(receipt.version, receipt.arch, "win32");
	const manifest: DesktopReleaseManifest = {
		...receipt.owner.identity,
		platform: "win32",
		arch: receipt.arch,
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
		runtimeLockSha256: digest,
		nodeArchive: { filename: "node.zip", sha256: digest },
		nativeAdmission: { schemaVersion: 1, bootstrapSha256: digest, hostSha256: digest },
		fuses: {
			RunAsNode: false,
			EnableNodeOptionsEnvironmentVariable: false,
			EnableNodeCliInspectArguments: false,
			EnableCookieEncryption: true,
			EnableEmbeddedAsarIntegrityValidation: true,
			OnlyLoadAppFromAsar: true,
			GrantFileProtocolExtraPrivileges: false,
		},
		checksums: Object.fromEntries(desktopResourcePathsForPlatform("win32").map((key) => [key, digest])),
		artifacts: [{ path: name, bytes: 10, sha256: digest }],
	};
	await writeDesktopJson(path, manifest);
	receipt.source = "release";
	receipt.distributionMode = "windows-unsigned";
	receipt.release = {
		manifestSha256: await desktopFileSha256(path),
		containerName: name,
		containerSha256: digest,
		sourceSha: manifest.sourceSha,
	};
	await writeDesktopJson(receiptPath, receipt);
	return path;
}

async function fixture() {
	const { dependencies } = await createInstallerDependencies(home);
	const { owner, managedRoot: root } = dependencies;
	const appPath = join(home, "Programs", "Quarterdeck");
	const presentation = { install: vi.fn(async () => {}), uninstall: vi.fn(async () => {}) };
	const ctx: WindowsInstallationContext = {
		root,
		appPath,
		dependencies: { ...dependencies, appPath, platform: "win32", arch: "x64", presentation },
	};
	await mkdir(root, { mode: 0o700 });
	const selector = join(root, "managed-installation.json");
	const journal = join(root, "transaction.json");
	const pending = async () => windowsActivationJournalSchema.parse(await readDesktopJson(journal));
	const selection = async () => {
		const value = await readWindowsSelection(root);
		if (!value) throw new Error("Expected selection");
		return value;
	};

	// The transaction consumes the verified preparation result. No native code or shell runs here.
	async function prepare(label: string, launcher = dispatcher) {
		const id = randomUUID();
		const stage = join(dirname(appPath), `.Quarterdeck-install-${id}`);
		const stagedApp = join(stage, "Quarterdeck.app");
		const bootstrap = join(stagedApp, "host/resources/runtime/installation-admission.exe");
		await mkdir(dirname(bootstrap), { recursive: true, mode: 0o700 });
		await staging.writeDesktopStageOwner(stage, id, appPath, owner, dependencies.stageIdentity);
		await writeFile(bootstrap, launcher + label);
		await writeFile(join(stagedApp, "Quarterdeck.exe"), launcher + label);
		await writeFile(join(stagedApp, "host/Quarterdeck.exe"), `host-${label}`);
		const asar = join(stagedApp, "host/resources/app.asar");
		await writeFile(asar, label);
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
			desktopLaunchProtocolVersion: 1,
			updatesEnabled: false,
			owner,
			signing: { verified: false, teamId: null },
			release: null,
		};
		await writeDesktopJson(join(stage, "receipt.json"), receipt);
		return {
			stage,
			stagedApp,
			receipt,
			payload: windowsPayloadPath(appPath, receipt.installId),
			record: windowsReceiptPath(root, receipt.installId),
			// Simulate a pre-guard installer interrupted just after committing the selector.
			async commitUnchecked(oldReceipt: ManagedDesktopInstallationReceipt | null = null) {
				const previousSelector = await readWindowsSelection(root);
				const base = await prepareIntent(ctx, stage, bootstrap);
				const candidate = await stageGeneration(ctx, stage, receipt, previousSelector);
				await writeDesktopJson(journal, {
					...base,
					...candidate,
					oldReceipt,
					previousSelector,
					newReceipt: receipt,
					backup: null,
				});
				const app = join(stage, "public");
				if (previousSelector)
					await rename(join(app, "versions", receipt.installId), join(appPath, "versions", receipt.installId));
				else await rename(app, appPath);
				await mkdir(join(root, "generations"), { recursive: true });
				await rename(join(stage, "generations", receipt.installId), join(root, "generations", receipt.installId));
				await writeDesktopJson(selector, candidate.newSelector);
			},
			activate: async (previous: ManagedDesktopInstallationReceipt | null = null) =>
				activateWindowsGeneration(
					ctx,
					stage,
					{ receipt, stagedApp, bootstrap },
					previous,
					await readWindowsSelection(root),
				),
		};
	}
	async function legacy() {
		const old = await prepare("legacy");
		await rename(old.stagedApp, appPath);
		await writeDesktopJson(selector, old.receipt);
		await rm(old.stage, { recursive: true });
		return old;
	}
	return { ctx, root, appPath, owner, presentation, selector, journal, pending, selection, prepare, legacy };
}

describe("Windows immutable activation under exclusive admission", () => {
	it("pins the isolation module through the exact public manifest without extending release receipts", async () => {
		const f = await fixture();
		const a = await f.prepare("public");
		await release(a.stage, a.receipt, join(a.stage, "receipt.json"));
		await a.activate();
		expect(await readDesktopJson(a.record)).not.toHaveProperty("windowsAdmissionIsolationSha256");
		expect(await windowsIsolationDigest(f.root, a.receipt)).toBe("a".repeat(64));
		const path = join(dirname(a.record), "release-manifest.json");
		await writeFile(path, `${await readFile(path, "utf8")} `);
		await expect(windowsIsolationDigest(f.root, a.receipt)).rejects.toMatchObject({ code: "installation_changed" });
	});

	it("rejects an early v3 candidate even when no dispatcher would be retained", async () => {
		const f = await fixture();
		const candidate = await f.prepare("early", earlyDispatcher);
		await expect(candidate.activate()).rejects.toMatchObject({ code: "invalid_artifact" });
		for (const path of [f.selector, f.appPath, f.journal]) expect(await desktopPathExists(path)).toBe(false);
	});

	it("recovers a verified early v3 install but never finishes a new payload behind its old stable pair", async () => {
		const f = await fixture();
		const old = await f.prepare("early", earlyDispatcher);
		await old.commitUnchecked();
		await recoverWindowsActivation(f.ctx);
		const first = await f.selection();
		expect(await desktopPathExists(f.journal)).toBe(false);
		const next = await f.prepare("current");
		await next.commitUnchecked(old.receipt);
		const pending = await f.pending();
		await expect(recoverWindowsActivation(f.ctx)).rejects.toThrow(/quarterdeck desktop uninstall/u);
		expect(await f.pending()).toEqual(pending);
		expect(f.presentation.install).toHaveBeenCalledOnce();
		expect(await desktopPathExists(join(f.root, "retired", `${first.installId}.json`))).toBe(false);
		// Strict uninstall can still drain and remove this committed pair without presenting it.
		expect(await recoverWindowsActivation(f.ctx, true)).toBeTypeOf("function");
	});

	it("keeps the first dispatchers and both payloads, retires before clearing intent, and retries committed presentation", async () => {
		const f = await fixture();
		const a = await f.prepare("A");
		await a.activate();
		const first = await f.selection();
		const binaries = ["Quarterdeck.exe", "Quarterdeck-watch.exe"].map((name) => join(f.appPath, name));
		const inodes = await Promise.all(binaries.map(async (path) => (await lstat(path, { bigint: true })).ino));
		const b = await f.prepare("B");
		f.presentation.install.mockRejectedValueOnce(new Error("interrupted shortcut"));
		await expect(b.activate(a.receipt)).rejects.toThrow("interrupted shortcut");
		const second = await f.selection();
		expect(second.installId).toBe(b.receipt.installId);
		expect(second.dispatcherSha256).toBe(first.dispatcherSha256);
		expect(second.receiptSha256).toBe(await desktopFileSha256(b.record));
		expect((await f.pending()).previousSelector).toEqual(first);
		await recoverWindowsActivation(f.ctx);
		expect(await desktopPathExists(join(f.root, "retired", `${first.installId}.json`))).toBe(true);
		expect(f.presentation.install).toHaveBeenLastCalledWith(f.appPath);
		for (const [index, path] of binaries.entries()) {
			expect((await lstat(path, { bigint: true })).ino).toBe(inodes[index]);
			expect(await readFile(path, "utf8")).toBe(`${dispatcher}A`);
		}
		for (const item of [a, b]) {
			expect(await desktopAppTreeSha256(item.payload, "win32")).toBe(item.receipt.appTreeSha256);
			expect(await desktopPathExists(item.stage)).toBe(false);
		}
		expect(await desktopPathExists(f.journal)).toBe(false);
	});

	it("retains pending shortcut repair when strict uninstall refuses an occupied predecessor", async () => {
		const f = await fixture();
		const a = await f.prepare("A");
		await a.activate();
		const first = await f.selection();
		const b = await f.prepare("B");
		f.presentation.install.mockRejectedValueOnce(new Error("interrupted shortcut"));
		await expect(b.activate(a.receipt)).rejects.toThrow("interrupted shortcut");
		const pending = await f.pending();
		const complete = await recoverWindowsActivation(f.ctx, true);
		expect(complete).toBeTypeOf("function");
		// Caller cannot drain A and must abandon the deferred completion without invoking it.
		expect(await f.pending()).toEqual(pending);
		expect(await desktopPathExists(join(f.root, "retired", `${first.installId}.json`))).toBe(true);
		expect(f.presentation.install).toHaveBeenCalledTimes(2);
		expect(f.presentation.uninstall).not.toHaveBeenCalled();
		await recoverWindowsActivation(f.ctx);
		expect(f.presentation.install).toHaveBeenCalledTimes(3);
		expect((await f.selection()).installId).toBe(b.receipt.installId);
		for (const path of [b.stage, f.journal]) expect(await desktopPathExists(path)).toBe(false);
	});

	it("does not discard pending repair if the selected receipt changes during preflight", async () => {
		const f = await fixture();
		const a = await f.prepare("A");
		f.presentation.install.mockRejectedValueOnce(new Error("interrupted shortcut"));
		await expect(a.activate()).rejects.toThrow("interrupted shortcut");
		const complete = await recoverWindowsActivation(f.ctx, true);
		if (!complete) throw new Error("Expected deferred completion");
		await writeFile(a.record, JSON.stringify(a.receipt));
		await expect(complete()).rejects.toMatchObject({ code: "installation_changed" });
		expect((await f.pending()).newReceipt).toEqual(a.receipt);
		expect(f.presentation.uninstall).not.toHaveBeenCalled();
	});

	it("does not require publishing over an unrelated shortcut before admitted removal", async () => {
		const f = await fixture();
		const a = await f.prepare("A");
		f.presentation.install.mockRejectedValue(new Error("unrelated shortcut"));
		await expect(a.activate()).rejects.toThrow("unrelated shortcut");
		await expect(recoverWindowsActivation(f.ctx)).rejects.toThrow("unrelated shortcut");
		const complete = await recoverWindowsActivation(f.ctx, true);
		expect((await f.pending()).newReceipt).toEqual(a.receipt);
		await complete?.();
		expect(await desktopPathExists(f.journal)).toBe(false);
		const selected = await f.selection();
		const uninstall = () => uninstallWindowsGeneration(f.ctx, a.receipt, selected);
		// An interrupted removal may have restored the app but not its shortcut.
		f.ctx.dependencies.checkpoint = async (phase) => {
			if (phase === "backed_up") throw new Error("interrupted uninstall");
		};
		await expect(uninstall()).rejects.toThrow("interrupted uninstall");
		expect((await f.pending()).newReceipt).toBeNull();
		delete f.ctx.dependencies.checkpoint;
		const restored = await recoverWindowsActivation(f.ctx, true);
		expect((await f.pending()).oldReceipt).toEqual(a.receipt);
		await restored?.();
		await uninstall();
		expect(f.presentation.uninstall).toHaveBeenCalledTimes(2);
		for (const path of [f.selector, f.appPath, f.journal]) expect(await desktopPathExists(path)).toBe(false);
	});

	it("requires a verified stage until journal removal but defers orphan cleanup after commit", async () => {
		const f = await fixture();
		const a = await f.prepare("A");
		vi.spyOn(staging, "assertDesktopStageRemovable").mockRejectedValueOnce(new Error("unsafe stage"));
		await expect(a.activate()).rejects.toThrow("unsafe stage");
		expect((await f.pending()).newReceipt).toEqual(a.receipt);
		const cleanup = vi.spyOn(staging, "removeDesktopStage").mockRejectedValue(new Error("sharing violation"));
		await recoverWindowsActivation(f.ctx);
		expect(await desktopPathExists(f.journal)).toBe(false);
		expect(await desktopPathExists(join(a.stage, "stage-owner.json"))).toBe(true);
		await uninstallWindowsGeneration(f.ctx, a.receipt, await f.selection());
		expect(cleanup).toHaveBeenCalledTimes(2);
		for (const path of [f.selector, f.appPath, f.journal]) expect(await desktopPathExists(path)).toBe(false);
	});

	it("does not fail a fresh activation when only orphan cleanup remains", async () => {
		const f = await fixture();
		const a = await f.prepare("A");
		vi.spyOn(staging, "removeDesktopStage").mockRejectedValue(new Error("sharing violation"));
		await a.activate();
		expect((await f.selection()).installId).toBe(a.receipt.installId);
		expect(await desktopPathExists(f.journal)).toBe(false);
		expect(await desktopPathExists(a.stage)).toBe(true);
	});

	it.each(["backed_up", "promoted", "metadata_written"])("restores the entire legacy root at %s", async (phase) => {
		const f = await fixture();
		const old = await f.legacy();
		const next = await f.prepare("new");
		f.ctx.dependencies.checkpoint = async (current) => {
			if (current === phase) throw new Error("precommit fault");
		};
		await expect(next.activate(old.receipt)).rejects.toThrow("precommit fault");
		expect(await readDesktopJson(f.selector)).toEqual(old.receipt);
		expect(await desktopAppTreeSha256(f.appPath, "win32")).toBe(old.receipt.appTreeSha256);
		for (const path of [next.stage, next.record, f.journal]) expect(await desktopPathExists(path)).toBe(false);
	});

	it("recovers a precommit crash by exact predecessor, not by the presence of a published candidate", async () => {
		const f = await fixture();
		const old = await f.legacy();
		const next = await f.prepare("new");
		const helper = join(next.stage, "mutation-bootstrap.exe");
		f.ctx.dependencies.checkpoint = async (phase) => {
			if (phase !== "metadata_written") return;
			await rename(helper, `${helper}.unavailable`); // Prevent live rollback, leaving a real journal.
			throw new Error("interruption");
		};
		await expect(next.activate(old.receipt)).rejects.toThrow("interruption");
		expect(await desktopPathExists(next.payload)).toBe(true);
		await rename(`${helper}.unavailable`, helper);
		await recoverWindowsActivation(f.ctx);
		expect(await readDesktopJson(f.selector)).toEqual(old.receipt);
		expect(await desktopAppTreeSha256(f.appPath, "win32")).toBe(old.receipt.appTreeSha256);
		expect(await desktopPathExists(f.journal)).toBe(false);
	});

	it("does not seal changed npm ownership or a substituted dispatcher pair", async () => {
		const f = await fixture();
		const a = await f.prepare("A");
		await a.activate();
		const first = await f.selection();
		const b = await f.prepare("B");
		const manifest = join(f.owner.packageRoot, "dist/build-manifest.json");
		f.ctx.dependencies.checkpoint = async (phase) => {
			if (phase === "metadata_written")
				await writeDesktopJson(manifest, { ...f.owner.identity, buildId: randomUUID() });
		};
		await expect(b.activate(a.receipt)).rejects.toMatchObject({ code: "installation_changed" });
		expect(await f.selection()).toEqual(first);
		expect(await desktopPathExists(b.payload)).toBe(false);
		await writeDesktopJson(manifest, f.owner.identity);
		delete f.ctx.dependencies.checkpoint;
		const c = await f.prepare("C");
		for (const name of ["Quarterdeck.exe", "Quarterdeck-watch.exe"])
			await writeFile(join(f.appPath, name), `${dispatcher}substitute`);
		await expect(c.activate(a.receipt)).rejects.toMatchObject({ code: "installation_changed" });
		expect(await f.selection()).toEqual(first);
		expect(await desktopPathExists(c.payload)).toBe(false);
	});

	it("refuses a release with a different launcher before publishing over a local selection", async () => {
		const f = await fixture();
		const a = await f.prepare("A");
		await a.activate();
		const first = await f.selection();
		const b = await f.prepare("B");
		await release(b.stage, b.receipt, join(b.stage, "receipt.json"));
		const checkpoint = vi.fn(async () => {});
		f.ctx.dependencies.checkpoint = checkpoint;
		await expect(b.activate(a.receipt)).rejects.toMatchObject({ code: "owner_conflict" });
		expect(checkpoint).not.toHaveBeenCalled();
		expect(await f.selection()).toEqual(first);
		expect(await readFile(join(f.appPath, "Quarterdeck.exe"), "utf8")).toBe(`${dispatcher}A`);
		for (const path of [b.payload, b.record, f.journal]) expect(await desktopPathExists(path)).toBe(false);
	});

	it("retains the exact legacy release proof until commit and keeps the new one outside the hashed payload", async () => {
		const f = await fixture();
		const old = await f.legacy();
		const legacyManifest = await release(f.root, old.receipt, f.selector);
		const next = await f.prepare("new");
		await release(next.stage, next.receipt, join(next.stage, "receipt.json"));
		f.ctx.dependencies.checkpoint = async (phase) => {
			if (phase === "metadata_written") {
				expect(await desktopFileSha256(legacyManifest)).toBe(old.receipt.release?.manifestSha256);
				expect(await readDesktopJson(f.selector)).toEqual(old.receipt);
			}
		};
		await next.activate(old.receipt);
		expect(await desktopPathExists(legacyManifest)).toBe(false);
		expect(await desktopAppTreeSha256(next.payload, "win32")).toBe(next.receipt.appTreeSha256);
		const proof = join(dirname(next.record), "release-manifest.json");
		expect(await desktopFileSha256(proof)).toBe(next.receipt.release?.manifestSha256);
		await uninstallWindowsGeneration(f.ctx, next.receipt, await f.selection());
		expect(await desktopPathExists(proof)).toBe(false);
	});

	it("retains changed backup material during committed migration cleanup", async () => {
		const f = await fixture();
		const old = await f.legacy();
		const next = await f.prepare("new");
		f.ctx.dependencies.checkpoint = async (phase) => {
			if (phase === "cleanup_authorized") throw new Error("interrupted removal");
		};
		await expect(next.activate(old.receipt)).rejects.toThrow("interrupted removal");
		delete f.ctx.dependencies.checkpoint;
		const backup = join(next.stage, "backup.app");
		const extra = join(backup, "extra");
		await writeFile(extra, "preserve");
		await expect(recoverWindowsActivation(f.ctx)).rejects.toMatchObject({ code: "installation_changed" });
		expect(await readFile(extra, "utf8")).toBe("preserve");
		await rm(extra);
		await recoverWindowsActivation(f.ctx);
		expect(await desktopPathExists(next.stage)).toBe(false);
		expect((await f.selection()).installId).toBe(next.receipt.installId);
	});

	it("refuses a changed receipt before recovering a committed selector", async () => {
		const f = await fixture();
		const a = await f.prepare("A");
		f.presentation.install.mockRejectedValueOnce(new Error("interrupted shortcut"));
		await expect(a.activate()).rejects.toThrow("interrupted shortcut");
		await writeFile(a.record, JSON.stringify(a.receipt)); // Even a reserialization breaks the digest binding.
		await expect(recoverWindowsActivation(f.ctx)).rejects.toMatchObject({ code: "installation_changed" });
		await expect(recoverWindowsActivation(f.ctx, true)).rejects.toMatchObject({ code: "installation_changed" });
		expect(f.presentation.install).toHaveBeenCalledOnce();
		expect(await desktopPathExists(f.journal)).toBe(true);
	});

	it("preflights all selected files, rolls back interrupted uninstall and resumes only sealed survivors", async () => {
		const f = await fixture();
		const a = await f.prepare("A");
		await a.activate();
		const selected = await f.selection();
		const uninstall = () => uninstallWindowsGeneration(f.ctx, a.receipt, selected);
		const lock = join(f.root, "admission.lock");
		await writeFile(lock, "preserved");
		const unrelated = join(f.appPath, "unknown.txt");
		await writeFile(unrelated, "preserve");
		await expect(uninstall()).rejects.toMatchObject({ code: "installation_changed" });
		expect(f.presentation.uninstall).not.toHaveBeenCalled();
		await rm(unrelated);
		f.ctx.dependencies.checkpoint = async (phase) => {
			if (phase === "backed_up") throw new Error("before commit");
		};
		await expect(uninstall()).rejects.toThrow("before commit");
		expect(await f.selection()).toEqual(selected);
		expect(await desktopPathExists(f.journal)).toBe(false);
		f.ctx.dependencies.checkpoint = async (phase) => {
			if (phase === "cleanup_authorized") throw new Error("after commit");
		};
		await expect(uninstall()).rejects.toThrow("after commit");
		delete f.ctx.dependencies.checkpoint;
		const pending = await f.pending();
		expect(pending.newReceipt).toBeNull();
		expect(pending.oldReceipt?.installId).toBe(selected.installId);
		expect(await readWindowsSelection(f.root)).toBeNull();
		const backup = join(pending.stage, "backup.app");
		await rm(join(backup, "Quarterdeck-watch.exe"));
		await writeFile(join(backup, "inserted"), "preserve");
		await expect(recoverWindowsActivation(f.ctx)).rejects.toMatchObject({ code: "installation_changed" });
		expect(await readFile(join(backup, "inserted"), "utf8")).toBe("preserve");
		await rm(join(backup, "inserted"));
		await recoverWindowsActivation(f.ctx);
		for (const path of [a.record, f.appPath, pending.stage, f.selector, f.journal])
			expect(await desktopPathExists(path)).toBe(false);
		expect(await readFile(lock, "utf8")).toBe("preserved");
	});
});
