import { type SpawnOptions, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeDesktopEnvironmentPreferences } from "../src/environment-preferences.js";
import { resolveDesktopRuntimeEnvironment } from "../src/runtime-environment.js";

// Preferences use host path defaults even when the launch resolver is simulating macOS.
// Keep the real Windows temp directory for disk I/O, but use POSIX executable paths.
vi.mock("node:path", async (importOriginal) => {
	const native = await importOriginal<typeof path>();
	return { ...native, join: native.posix.join, normalize: native.posix.normalize, delimiter: native.posix.delimiter };
});
const { join } = path.posix;

async function resolveOnMac(options: Parameters<typeof resolveDesktopRuntimeEnvironment>[0]) {
	// Scope the platform override to composition: preference writes need native fsync semantics.
	vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
	try {
		return await resolveDesktopRuntimeEnvironment(options);
	} finally {
		vi.unstubAllGlobals();
	}
}

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
	const diskRoot = await mkdtemp(join(tmpdir(), "quarterdeck-runtime-environment-"));
	roots.push(diskRoot);
	const windows = process.platform === "win32";
	const root = windows ? "/synthetic" : diskRoot;
	const home = join(root, "home with spaces");
	const discovered = join(home, ".local", "bin");
	const piBin = join(home, ".pi", "agent", "bin");
	const pi = join(piBin, "pi");
	if (!windows) {
		await Promise.all([mkdir(discovered, { recursive: true }), mkdir(piBin, { recursive: true })]);
		await writeFile(pi, "Synthetic Pi launcher; do not execute.\n", { mode: 0o700 });
	}
	const nodePath = join(root, "bundled", "bin", "node");
	const getLoginShell = vi.fn(() => "/bin/zsh");
	const spawnCapture = vi.fn(() => {
		throw new Error("Synthetic shell capture failure.");
	});
	return {
		root,
		discovered,
		piBin,
		options: {
			userDataPath: join(diskRoot, "app-data"),
			executableDiscovery: windows
				? {
						fileSystem: {
							isDirectory: async (directory: string) => directory === discovered,
							isExecutableFile: async (file: string) => file === pi,
							readDirectory: async () => null,
							readRegularFile: async () => null,
						},
					}
				: undefined,
			nodePath,
			platform: "darwin" as const,
			inheritedEnvironment: { HOME: home, PATH: "/synthetic/inherited", CUSTOM_VALUE: "synthetic" },
			getLoginShell,
			spawnCapture,
		},
	};
}

// Keep the production supervisor and private pipes. Replace only the user's login shell.
function successfulCapture() {
	return vi.fn((_executable: string, args: string[], options: SpawnOptions) =>
		spawn(
			process.execPath,
			[
				...args.slice(0, 3),
				process.execPath,
				"-e",
				"require('node:fs').writeSync(3, 'PATH=/synthetic/login/bin\\0CUSTOM_VALUE=imported\\0NODE_OPTIONS=--inspect\\0')",
			],
			options,
		),
	);
}

describe("desktop runtime environment composition", () => {
	it.skipIf(process.platform === "win32").each(["absent", "legacy"])(
		"imports the login shell for %s saved preferences on ordinary desktop startup",
		async (saved) => {
			const { options, discovered, piBin } = await fixture();
			if (saved === "legacy") {
				const directory = join(options.userDataPath, "environment-preferences");
				await mkdir(directory, { recursive: true });
				await writeFile(
					join(directory, "folders.json"),
					JSON.stringify({ version: 1, extraExecutableDirectories: [] }),
				);
			}
			const spawnCapture = successfulCapture();
			const result = await resolveOnMac({ ...options, spawnCapture });
			expect(result.source).toBe("login-shell");
			expect(result.preferences.importLoginShellEnvironment).toBe(true);
			const paths = result.environment.PATH?.split(":") ?? [];
			expect(paths).toContain("/synthetic/login/bin");
			expect(paths.indexOf(discovered)).toBeGreaterThan(paths.indexOf("/synthetic/login/bin"));
			expect(paths.indexOf(piBin)).toBeGreaterThan(paths.indexOf(discovered));
			expect(result.environment.CUSTOM_VALUE).toBe("imported");
			expect(options.getLoginShell).toHaveBeenCalledOnce();
			expect(spawnCapture).toHaveBeenCalledOnce();
		},
	);

	it("preserves explicit opt-out with shell-free executable discovery", async () => {
		const { options, discovered } = await fixture();
		await writeDesktopEnvironmentPreferences(options.userDataPath, {
			version: 1,
			extraExecutableDirectories: [],
			importLoginShellEnvironment: false,
		});
		const result = await resolveOnMac(options);
		expect(result.source).toBe("inherited");
		expect(result.preferences.importLoginShellEnvironment).toBe(false);
		expect(result.environment.PATH?.split(":")).toContain(discovered);
		expect(result.environment.CUSTOM_VALUE).toBe("synthetic");
		expect(options.getLoginShell).not.toHaveBeenCalled();
		expect(options.spawnCapture).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform === "win32")(
		"applies saved mode and folder precedence on each startup or guarded refresh",
		async () => {
			const { options, root } = await fixture();
			const override = join(root, "manual tools");
			await writeDesktopEnvironmentPreferences(options.userDataPath, {
				version: 1,
				extraExecutableDirectories: [override],
				importLoginShellEnvironment: true,
			});
			const spawnCapture = successfulCapture();
			const first = await resolveOnMac({ ...options, spawnCapture });
			expect(first.source).toBe("login-shell");
			expect(first.preferences.importLoginShellEnvironment).toBe(true);
			expect(first.environment.PATH?.split(":").slice(0, 3)).toEqual([
				join(root, "bundled", "bin"),
				override,
				"/synthetic/login/bin",
			]);
			expect(first.environment.CUSTOM_VALUE).toBe("imported");
			expect(first.environment.NODE_OPTIONS).toBeUndefined();
			expect(spawnCapture).toHaveBeenCalledOnce();
			await writeDesktopEnvironmentPreferences(options.userDataPath, {
				...first.preferences,
				importLoginShellEnvironment: false,
			});
			const refreshed = await resolveOnMac(options);
			expect(refreshed.source).toBe("inherited");
			expect(refreshed.environment.CUSTOM_VALUE).toBe("synthetic");
			expect(refreshed.environment.PATH?.split(":")[1]).toBe(override);
			expect(options.spawnCapture).not.toHaveBeenCalled();
		},
	);

	it("uses the disabled-mode PATH with saved overrides while preserving capture failure status", async () => {
		const { options, root, discovered, piBin } = await fixture();
		const override = join(root, "tools");
		await writeDesktopEnvironmentPreferences(options.userDataPath, {
			version: 1,
			extraExecutableDirectories: [override],
			importLoginShellEnvironment: true,
		});
		const result = await resolveOnMac(options);
		expect(result).toMatchObject({
			source: "fallback",
			failureReason: "capture_failed",
			processCleanup: "not_needed",
			preferences: { importLoginShellEnvironment: true },
		});
		expect(result.environment.PATH?.split(":").slice(0, 6)).toEqual([
			join(root, "bundled", "bin"),
			override,
			"/synthetic/inherited",
			discovered,
			piBin,
			"/usr/local/bin",
		]);
		await writeDesktopEnvironmentPreferences(options.userDataPath, {
			...result.preferences,
			importLoginShellEnvironment: false,
		});
		const disabled = await resolveOnMac(options);
		expect(disabled.source).toBe("inherited");
		expect(disabled.environment).toEqual(result.environment);
		expect(options.spawnCapture).toHaveBeenCalledOnce();
	});

	it("keeps synthetic labs isolated even with a saved shell import preference", async () => {
		const { options, discovered } = await fixture();
		await writeDesktopEnvironmentPreferences(options.userDataPath, {
			version: 1,
			extraExecutableDirectories: [],
			importLoginShellEnvironment: true,
		});
		const result = await resolveOnMac({ ...options, isolatedLab: true });
		expect(result.source).toBe("inherited");
		expect(result.environment.PATH?.split(":")).not.toContain(discovered);
		expect(options.getLoginShell).not.toHaveBeenCalled();
		expect(options.spawnCapture).not.toHaveBeenCalled();
	});
});
