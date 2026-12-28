import { win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopInstallation } from "../../src/desktop-install/index.js";
import { windowsSelectorSha256 } from "../../src/desktop-install/windows-selection.js";
import { assertDesktopGenerationIdentity } from "../src/desktop-launch-identity.js";
import { assertSameDesktopInstallation, preflightDesktopInstallation } from "../src/installation-preflight.js";

const installation: DesktopInstallation = {
	appPath: "/synthetic/Applications/Quarterdeck.app",
	version: "0.12.8",
	arch: "arm64",
	source: "local",
	installId: "installed",
	buildId: "build-local",
	appAsarSha256: "a".repeat(64),
	receiptPath: "/synthetic/installation/receipt.json",
	cleanupPending: false,
	owner: {
		kind: "link",
		prefix: "/synthetic/npm",
		packageSlot: "/synthetic/npm/lib/node_modules/quarterdeck",
		packageRoot: "/synthetic/checkout",
		identity: {
			schemaVersion: 1,
			version: "0.12.8",
			buildId: "build-local",
			sourceSha: "a".repeat(40),
			sourceDirty: false,
		},
	},
};
const input = {
	appPath: installation.appPath,
	version: installation.version,
	synthetic: false,
	platform: "darwin" as const,
};

describe("Windows generation admission", () => {
	const installId = "a1823621-e01a-42ef-ba36-1200787d2c15";
	const otherId = "5390066c-facb-45c0-b5c8-f30fb36077e6";
	const appPath = "C:\\synthetic\\Programs\\Quarterdeck";
	const physicalAppPath = win32.join(appPath, "versions", installId, "app");
	const metadata = "C:\\synthetic\\installation";
	const admission = { fd: 198, path: win32.join(metadata, "admission.lock") };
	const windowsSelection = {
		schemaVersion: 3 as const,
		installId,
		receiptSha256: "a".repeat(64),
		dispatcherSha256: "b".repeat(64),
		hostSha256: "c".repeat(64),
	};
	const selectorSha256 = windowsSelectorSha256(windowsSelection);
	const selected = {
		...installation,
		windowsSelectorSha256: selectorSha256,
		appPath,
		physicalAppPath,
		installId,
		receiptPath: win32.join(metadata, "generations", installId, "receipt.json"),
	};
	const generation = { ...input, appPath: physicalAppPath, platform: "win32" as const };
	const services = {
		validateAdmission: vi.fn(async () => admission),
		validateInstallation: vi.fn(async () => selected),
	};
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("QUARTERDECK_INSTALLATION_ID", installId);
		vi.stubEnv("QUARTERDECK_INSTALLATION_SELECTOR_SHA256", selectorSha256);
	});
	afterEach(() => vi.unstubAllEnvs());

	it("validates the stable root under fd 198, then pins the selected physical generation", async () => {
		const result = await preflightDesktopInstallation(generation, services);
		expect(services.validateAdmission).toHaveBeenCalledExactlyOnceWith({ appPath, synthetic: false, fd: 198 });
		expect(services.validateInstallation).toHaveBeenCalledExactlyOnceWith({ appPath, version: input.version });
		expect(result).toEqual({ installation: selected, admission: { ...admission, installId, selectorSha256 } });
	});
	it.each([undefined, otherId, installId.toUpperCase()])(
		"refuses absent or different dispatcher identity %s",
		async (id) => {
			vi.stubEnv("QUARTERDECK_INSTALLATION_ID", id);
			await expect(preflightDesktopInstallation(generation, services)).rejects.toMatchObject({
				code: "installation_changed",
			});
			expect(services.validateInstallation).not.toHaveBeenCalled();
		},
	);
	it.each([undefined, "", "d".repeat(64), selectorSha256.toUpperCase(), `${selectorSha256}\n`])(
		"requires the exact native selector digest %s",
		async (digest) => {
			vi.stubEnv("QUARTERDECK_INSTALLATION_SELECTOR_SHA256", digest);
			await expect(preflightDesktopInstallation(generation, services)).rejects.toMatchObject({
				code: "installation_changed",
			});
		},
	);
	it.each(["receiptSha256", "dispatcherSha256", "hostSha256"] as const)(
		"refuses same-ID %s drift between dispatch and initial preflight, and on restart or recovery",
		async (field) => {
			const replacement = { ...windowsSelection, [field]: "d".repeat(64) };
			const changed = { ...selected, windowsSelectorSha256: windowsSelectorSha256(replacement) };
			const validateInstallation = async () => changed;
			await expect(
				preflightDesktopInstallation(generation, { ...services, validateInstallation }),
			).rejects.toMatchObject({
				code: "installation_changed",
			});
			const pinned = await preflightDesktopInstallation(generation, services);
			// A changed environment cannot re-pin a running instance to the replacement either.
			vi.stubEnv("QUARTERDECK_INSTALLATION_SELECTOR_SHA256", changed.windowsSelectorSha256);
			const current = await preflightDesktopInstallation(generation, { ...services, validateInstallation });
			expect(() => assertSameDesktopInstallation(pinned, current)).toThrow();
		},
	);
	it("refuses another descriptor and a generation-shaped directory without a UUID", async () => {
		await expect(
			preflightDesktopInstallation(generation, {
				...services,
				validateAdmission: async () => ({ ...admission, fd: 4 }),
			}),
		).rejects.toMatchObject({ code: "installation_changed" });
		await expect(
			preflightDesktopInstallation(
				{ ...generation, appPath: win32.join(appPath, "versions/current/app") },
				services,
			),
		).rejects.toThrow();
	});
	it("does not allow a generation to use the noncanonical synthetic exemption", async () => {
		await expect(
			preflightDesktopInstallation(
				{ ...generation, synthetic: true },
				{ ...services, validateAdmission: async () => null },
			),
		).rejects.toMatchObject({ code: "incomplete_installation" });
	});
	it.each([
		{ installId: otherId },
		{ appPath: physicalAppPath },
		{ windowsSelectorSha256: undefined },
		{ physicalAppPath: undefined },
		{ physicalAppPath: win32.join(appPath, "versions", otherId, "app") },
		{ receiptPath: win32.join(metadata, "receipt.json") },
	])("rejects stale or misdirected selection %o", async (change) => {
		await expect(
			preflightDesktopInstallation(generation, {
				...services,
				validateInstallation: async () => ({ ...selected, ...change }),
			}),
		).rejects.toMatchObject({ code: "installation_changed" });
	});
	it("binds a requestless launch to its actual host, manifest and ASAR", () => {
		const exe = win32.join(physicalAppPath, "host", "Quarterdeck.exe");
		expect(() => assertDesktopGenerationIdentity(selected, selected, exe)).not.toThrow();
		expect(() =>
			assertDesktopGenerationIdentity(selected, selected, win32.join(appPath, "Quarterdeck.exe")),
		).toThrow();
		for (const identity of [
			null,
			{ ...selected, installId: otherId },
			{ ...selected, buildId: "changed" },
			{ ...selected, appAsarSha256: "b".repeat(64) },
		])
			expect(() => assertDesktopGenerationIdentity(selected, identity, exe)).toThrow();
	});
	it.each([{ installId: otherId }, { buildId: "rebuilt" }, { appAsarSha256: "b".repeat(64) }])(
		"refuses a changed pin on revalidation %o",
		(change) => {
			const pinned = { installation: selected, admission };
			expect(() => assertSameDesktopInstallation(pinned, structuredClone(pinned))).not.toThrow();
			expect(() =>
				assertSameDesktopInstallation(pinned, { ...pinned, installation: { ...selected, ...change } }),
			).toThrow();
		},
	);
});

describe("desktop installation admission", () => {
	it("requires native admission before inspecting the recorded owner and installed pair", async () => {
		const admission = { fd: 198, path: "/synthetic/installation/admission.lock" };
		const calls: string[] = [];
		const validateAdmission = vi.fn(async () => {
			calls.push("admission");
			return admission;
		});
		const validateInstallation = vi.fn(async () => {
			calls.push("owner");
			return installation;
		});
		expect(await preflightDesktopInstallation(input, { validateAdmission, validateInstallation })).toEqual({
			installation,
			admission,
		});
		expect(calls).toEqual(["admission", "owner"]);
		expect(validateAdmission).toHaveBeenCalledExactlyOnceWith({ appPath: input.appPath, synthetic: false });
		expect(validateInstallation).toHaveBeenCalledExactlyOnceWith({
			appPath: input.appPath,
			version: input.version,
		});
	});

	it("refuses moved or unadmitted bundles before owner inspection", async () => {
		const validateInstallation = vi.fn(async () => installation);
		const failure = new Error("Open the installed app or repair installation.");
		await expect(
			preflightDesktopInstallation(input, {
				validateAdmission: async () => {
					throw failure;
				},
				validateInstallation,
			}),
		).rejects.toBe(failure);
		expect(validateInstallation).not.toHaveBeenCalled();
	});

	it("never admits an ordinary app without a lifetime native descriptor", async () => {
		const validateInstallation = vi.fn(async () => installation);
		await expect(
			preflightDesktopInstallation(input, { validateAdmission: async () => null, validateInstallation }),
		).rejects.toMatchObject({ code: "incomplete_installation" });
		expect(validateInstallation).not.toHaveBeenCalled();
	});

	it("preserves missing-owner and pairing failures for the repair surface", async () => {
		const failure = new Error("The recorded npm package changed. Run its desktop install command.");
		await expect(
			preflightDesktopInstallation(input, {
				validateAdmission: async () => ({ fd: 198, path: "/synthetic/installation/admission.lock" }),
				validateInstallation: async () => {
					throw failure;
				},
			}),
		).rejects.toBe(failure);
	});

	it("allows only the admission validator's explicit noncanonical synthetic exemption", async () => {
		const validateInstallation = vi.fn(async () => installation);
		expect(
			await preflightDesktopInstallation(
				{ ...input, synthetic: true },
				{ validateAdmission: async () => null, validateInstallation },
			),
		).toEqual({ installation: null, admission: null });
		expect(validateInstallation).not.toHaveBeenCalled();
		await preflightDesktopInstallation(
			{ ...input, synthetic: true },
			{
				validateAdmission: async () => ({ fd: 198, path: "/synthetic/installation/admission.lock" }),
				validateInstallation,
			},
		);
		expect(validateInstallation).toHaveBeenCalledOnce();
	});
});
