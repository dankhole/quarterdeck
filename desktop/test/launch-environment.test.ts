import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryOwnedProcessSnapshot } from "../../src/server/owned-process-snapshot.js";
import {
	createDesktopLaunchEnvironmentResolver,
	type DesktopLaunchEnvironmentOptions,
	sanitizeDesktopHelperEnvironment,
} from "../src/launch-environment.js";

const children: ChildProcess[] = [];
const itOnPosix = it.skipIf(process.platform === "win32");
afterEach(async () => {
	// A closed control pipe also stops the real supervisor if an assertion fails.
	await Promise.all(
		children.map(async (child) => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			child.kill("SIGTERM");
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 250);
				child.once("close", () => {
					clearTimeout(timer);
					resolve();
				});
			});
		}),
	);
	children.splice(0);
	vi.restoreAllMocks();
});

function spawnFixture(args: string[], options: SpawnOptions): ChildProcess {
	const child = spawn(process.execPath, args, options);
	children.push(child);
	return child;
}

function spawnSyntheticShell(args: string[], script: string, options: SpawnOptions): ChildProcess {
	return spawnFixture([...args.slice(0, 3), process.execPath, "-e", script], options);
}

function environmentOptions(overrides: Partial<DesktopLaunchEnvironmentOptions> = {}): DesktopLaunchEnvironmentOptions {
	return {
		nodePath: "/Applications/Quarterdeck Test.app/runtime/bin/node",
		inheritedEnvironment: {
			PATH: "/synthetic/agents/bin",
			HOME: "/synthetic/home",
			USER: "synthetic",
			SECRET_TEST_TOKEN: "synthetic-secret",
		},
		platform: "darwin",
		mode: "login-shell",
		getLoginShell: () => "/bin/zsh",
		captureTimeoutMs: 1_000,
		cleanupTimeoutMs: 2_000,
		...overrides,
	};
}

describe("desktop launch environment", () => {
	it("preserves provider configuration, strips injection, and prepends the pinned Node directory", () => {
		const inherited = {
			PATH: "/synthetic/bin:.:relative:/usr/bin:/synthetic/bin",
			HOME: "/synthetic/home",
			CODEX_HOME: "/synthetic/config",
			ANTHROPIC_API_KEY: "synthetic-provider-secret",
			NODE_OPTIONS: "--require malicious.js --inspect=0.0.0.0:9229",
			ELECTRON_RUN_AS_NODE: "1",
			VSCODE_INSPECTOR_OPTIONS: "synthetic-inspector",
			NODE_CHANNEL_FD: "9",
			DYLD_INSERT_LIBRARIES: "/synthetic/injection.dylib",
			quarterdeck_installation_id: "untrusted",
			QUARTERDECK_INSTALLATION_LOCK_FD: "99",
			QUARTERDECK_INSTALLATION_LOCK_PATH: "/untrusted/installation.lock",
			"BASH_FUNC_override%%": "() { injected; }",
			INVALID_VALUE: "invalid\0value",
		};
		const environment = sanitizeDesktopHelperEnvironment(
			{ ...inherited, quarterdeck_companion_assets_dir: "/untrusted" },
			"/Bundle With Spaces/runtime/bin/node",
			[],
			"darwin",
		);
		expect(environment.quarterdeck_companion_assets_dir).toBeUndefined();
		expect(environment.HOME).toBe(inherited.HOME);
		expect(environment.CODEX_HOME).toBe(inherited.CODEX_HOME);
		expect(environment.ANTHROPIC_API_KEY).toBe(inherited.ANTHROPIC_API_KEY);
		expect(environment.PATH?.split(":")).toEqual([
			"/Bundle With Spaces/runtime/bin",
			"/synthetic/bin",
			"/usr/bin",
			"/usr/local/bin",
			"/opt/homebrew/bin",
			"/bin",
			"/usr/sbin",
			"/sbin",
		]);
		for (const name of [
			"NODE_OPTIONS",
			"ELECTRON_RUN_AS_NODE",
			"VSCODE_INSPECTOR_OPTIONS",
			"NODE_CHANNEL_FD",
			"DYLD_INSERT_LIBRARIES",
			"quarterdeck_installation_id",
			"QUARTERDECK_INSTALLATION_LOCK_FD",
			"QUARTERDECK_INSTALLATION_LOCK_PATH",
			"BASH_FUNC_override%%",
			"INVALID_VALUE",
		]) {
			expect(environment[name]).toBeUndefined();
		}
		expect(inherited.NODE_OPTIONS).toContain("--inspect");
	});

	it.each([
		{ isolatedLab: true, mode: "login-shell" as const },
		{ mode: "inherit" as const },
		{ inheritedEnvironment: { QUARTERDECK_AGENT_LAB: "1", PATH: "/synthetic/fake-agent" } },
		{ platform: "linux" as const },
	])("reuses explicit, lab, and nonmac launch environments without discovery or a shell", async (override) => {
		const getLoginShell = vi.fn(() => "/bin/zsh");
		const spawnCapture = vi.fn(() => {
			throw new Error("shell must not run");
		});
		const isDirectory = vi.fn(async () => false);
		const isExecutableFile = vi.fn(async () => false);
		const readDirectory = vi.fn(async () => null);
		const readRegularFile = vi.fn(async () => null);
		const options = environmentOptions({
			...override,
			getLoginShell,
			spawnCapture,
			executableDiscovery: { fileSystem: { isDirectory, isExecutableFile, readDirectory, readRegularFile } },
		});
		const resolveEnvironment = createDesktopLaunchEnvironmentResolver(options);
		const result = await resolveEnvironment();
		expect(result.source).toBe("inherited");
		expect(result.environment.PATH).toContain(options.inheritedEnvironment.PATH);
		expect(getLoginShell).not.toHaveBeenCalled();
		expect(spawnCapture).not.toHaveBeenCalled();
		expect(isDirectory).not.toHaveBeenCalled();
		expect(isExecutableFile).not.toHaveBeenCalled();
		expect(readDirectory).not.toHaveBeenCalled();
		expect(readRegularFile).not.toHaveBeenCalled();
	});

	it.each([undefined, "auto"] as const)("never captures a shell in default/auto mode (%s)", async (mode) => {
		const getLoginShell = vi.fn(() => "/bin/zsh");
		const spawnCapture = vi.fn(() => {
			throw new Error("shell must not run");
		});
		const options = environmentOptions({ mode, getLoginShell, spawnCapture });
		const result = await createDesktopLaunchEnvironmentResolver(options)();
		expect(result.source).toBe("inherited");
		expect(result.environment.PATH?.split(":").slice(0, 2)).toEqual([
			"/Applications/Quarterdeck Test.app/runtime/bin",
			"/synthetic/agents/bin",
		]);
		expect(getLoginShell).not.toHaveBeenCalled();
		expect(spawnCapture).not.toHaveBeenCalled();
	});

	itOnPosix("captures through a private pipe using only the fixed interactive login command", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
		const spawnCapture = vi.fn((executable: string, args: string[], options: SpawnOptions) => {
			expect(executable).toBe(environmentOptions().nodePath);
			expect(args.slice(2)).toEqual(["--", "/bin/zsh", "-i", "-l", "-c", "exec /usr/bin/env -0 >&3"]);
			expect(options.stdio).toEqual(["pipe", "pipe", "ignore", "pipe"]);
			expect(options.shell).toBe(false);
			expect(options.detached).toBe(true);
			return spawnSyntheticShell(
				args,
				"console.log('startup noise'); console.error('startup error'); require('node:fs').writeSync(3, Buffer.from('PATH=/synthetic/login/bin:/synthetic/home/.local/bin\\0HOME=/synthetic/captured\\0CUSTOM_VALUE=one=two\\nthree\\0NODE_OPTIONS=--inspect\\0'));",
				options,
			);
		});
		const localBin = "/synthetic/home/.local/bin";
		const npmBin = "/synthetic/home/.npm-global/bin";
		const piBin = "/synthetic/home/.pi/agent/bin";
		const nvmBin = "/synthetic/home/.nvm/versions/node/v22.1.0/bin";
		const resolver = createDesktopLaunchEnvironmentResolver(
			environmentOptions({
				spawnCapture,
				executableDiscovery: {
					fileSystem: {
						isDirectory: async (directory) => [localBin, npmBin, nvmBin].includes(directory),
						isExecutableFile: async (file) => file === `${piBin}/pi` || file === `${nvmBin}/node`,
						readDirectory: async () => ["v22.1.0"],
						readRegularFile: async () => "22",
					},
				},
			}),
		);
		const first = resolver();
		expect(resolver()).toBe(first);
		const result = await first;
		expect(result.source).toBe("login-shell");
		expect(result.environment.PATH?.split(":").slice(0, 7)).toEqual([
			"/Applications/Quarterdeck Test.app/runtime/bin",
			"/synthetic/login/bin",
			localBin,
			npmBin,
			piBin,
			nvmBin,
			"/usr/local/bin",
		]);
		expect(result.environment.HOME).toBe("/synthetic/captured");
		expect(result.environment.CUSTOM_VALUE).toBe("one=two\nthree");
		expect(result.environment.SECRET_TEST_TOKEN).toBe("synthetic-secret");
		expect(result.environment.NODE_OPTIONS).toBeUndefined();
		expect(await resolver()).toBe(result);
		expect(spawnCapture).toHaveBeenCalledTimes(1);
		expect(consoleError).not.toHaveBeenCalled();
		expect(consoleLog).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform !== "darwin")(
		"loads a real interactive login shell with a synthetic profile and ignores startup noise",
		async () => {
			const home = await mkdtemp(join(tmpdir(), "quarterdeck-desktop-shell-"));
			try {
				const localBin = join(home, ".local", "bin");
				const nvmBin = join(home, ".nvm", "versions", "node", "synthetic", "bin");
				const bundledBin = join(home, "bundle", "bin");
				await Promise.all([localBin, nvmBin, bundledBin].map((directory) => mkdir(directory, { recursive: true })));
				const nodePath = join(bundledBin, "node");
				await symlink(process.execPath, nodePath);
				await writeFile(join(home, ".zprofile"), "export SYNTHETIC_LOGIN_PROFILE=loaded\n");
				await writeFile(
					join(home, ".zshrc"),
					[
						"[[ -o interactive ]] || return",
						'export PATH="$HOME/.local/bin:$HOME/.nvm/versions/node/synthetic/bin:$PATH"',
						'export NODE_OPTIONS="--require synthetic-injection.js"',
						"print 'startup noise: this is not an environment record'",
						"print -u2 'startup error noise'",
					].join("\n"),
				);
				const result = await createDesktopLaunchEnvironmentResolver(
					environmentOptions({
						inheritedEnvironment: {
							HOME: home,
							ZDOTDIR: home,
							QUARTERDECK_STATE_HOME: join(home, "state"),
							PATH: "/usr/bin:/bin",
						},
						nodePath,
						captureTimeoutMs: 3_000,
					}),
				)();
				expect(result.source).toBe("login-shell");
				expect(result.environment.SYNTHETIC_LOGIN_PROFILE).toBe("loaded");
				expect(result.environment.PATH?.split(":").slice(0, 3)).toEqual([bundledBin, localBin, nvmBin]);
				expect(result.environment.NODE_OPTIONS).toBeUndefined();
			} finally {
				await rm(home, { recursive: true, force: true });
			}
		},
	);

	it("does not allow inherited SHELL or an arbitrary executable to become a command", async () => {
		const spawnCapture = vi.fn(() => {
			throw new Error("must not execute an unapproved shell");
		});
		const result = await createDesktopLaunchEnvironmentResolver(
			environmentOptions({
				inheritedEnvironment: { SHELL: "/tmp/untrusted-shell", HOME: "/synthetic/home", PATH: "/synthetic/bin" },
				getLoginShell: () => "/tmp/untrusted-shell",
				spawnCapture,
			}),
		)();
		expect(result).toMatchObject({
			source: "fallback",
			failureReason: "unsupported_shell",
			processCleanup: "not_needed",
		});
		expect(spawnCapture).not.toHaveBeenCalled();
	});

	itOnPosix.each([
		["MALFORMED\\0", 0, "capture_invalid"],
		["DUPLICATE=1\\0DUPLICATE=2\\0", 0, "capture_invalid"],
		["BAD-NAME=value\\0", 0, "capture_invalid"],
		["MISSING_TERMINATOR=value", 0, "capture_invalid"],
		["", 7, "capture_failed"],
	] as const)("falls back after stopping an ordinary failed capture (%s, exit %s)", async (encoded, code, reason) => {
		const bytes = `SECRET_TEST_TOKEN=captured-secret\0CAPTURE_ONLY=not-imported\0${encoded.replaceAll("\\0", "\0")}`;
		const result = await createDesktopLaunchEnvironmentResolver(
			environmentOptions({
				spawnCapture: (_executable, args, options) =>
					spawnSyntheticShell(
						args,
						`require('node:fs').writeSync(3, Buffer.from(${JSON.stringify(bytes)})); process.exit(${code});`,
						options,
					),
			}),
		)();
		expect(result).toMatchObject({ source: "fallback", failureReason: reason, processCleanup: "stopped" });
		expect(result.environment.SECRET_TEST_TOKEN).toBe("synthetic-secret");
		expect(result.environment.CAPTURE_ONLY).toBeUndefined();
	});

	itOnPosix("bounds capture output and performs only one attempt after failure", async () => {
		const spawnCapture = vi.fn((_executable: string, args: string[], options: SpawnOptions) =>
			spawnSyntheticShell(
				args,
				"require('node:fs').writeSync(3, Buffer.alloc(1024, 65)); setTimeout(() => {}, 2000);",
				options,
			),
		);
		const resolver = createDesktopLaunchEnvironmentResolver(
			environmentOptions({ spawnCapture, maxCaptureBytes: 64 }),
		);
		const result = await resolver();
		expect(result).toMatchObject({
			source: "fallback",
			failureReason: "capture_output_limit",
			processCleanup: "stopped",
		});
		expect(await resolver()).toBe(result);
		expect(spawnCapture).toHaveBeenCalledTimes(1);
	});

	itOnPosix.each([false, true])("stops only the timed-out group (shell already exited: %s)", async (shellExited) => {
		const unrelated = spawnFixture(["-e", "setTimeout(() => {}, 3000);"], { stdio: "ignore" });
		const piBin = "/synthetic/home/.pi/agent/bin";
		const nvmBin = "/synthetic/home/.nvm/versions/node/v22.1.0/bin";
		let descendantPid = 0;
		let captureChild: ChildProcess | null = null;
		const result = await createDesktopLaunchEnvironmentResolver(
			environmentOptions({
				captureTimeoutMs: 400,
				executableDiscovery: {
					fileSystem: {
						isDirectory: async (directory) => directory === nvmBin,
						isExecutableFile: async (file) => file === `${piBin}/pi` || file === `${nvmBin}/node`,
						readDirectory: async () => ["v22.1.0"],
						readRegularFile: async () => "22",
					},
				},
				spawnCapture: (_executable, args, options) => {
					const child = spawnSyntheticShell(
						args,
						`const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2000);'], {stdio:['ignore','ignore','ignore',3]}); require('node:fs').writeSync(3, 'CHILD_PID=' + child.pid + '\\0'); ${shellExited ? "child.unref();" : "setTimeout(() => {}, 2000);"}`,
						options,
					);
					captureChild = child;
					const channel = child.stdio[3];
					if (channel instanceof Readable)
						channel.on("data", (chunk: Buffer) => {
							descendantPid = Number(chunk.toString("utf8").match(/CHILD_PID=(\d+)/u)?.[1]);
						});
					return child;
				},
			}),
		)();
		expect(result).toMatchObject({
			source: "fallback",
			failureReason: "capture_timeout",
			shellExitedBeforeTimeout: shellExited,
			processCleanup: "stopped",
		});
		expect(result.environment.PATH?.split(":").slice(0, 5)).toEqual([
			"/Applications/Quarterdeck Test.app/runtime/bin",
			"/synthetic/agents/bin",
			piBin,
			nvmBin,
			"/usr/local/bin",
		]);
		expect(result.environment.CHILD_PID).toBeUndefined();
		expect(descendantPid).toBeGreaterThan(0);
		const snapshot = await queryOwnedProcessSnapshot();
		const capturePid = (captureChild as ChildProcess | null)?.pid;
		expect(snapshot.find((row) => row.pid === capturePid && !row.zombie)).toBeUndefined();
		expect(snapshot.find((row) => row.pid === descendantPid && !row.zombie)).toBeUndefined();
		expect(snapshot.find((row) => row.pid === unrelated.pid && !row.zombie)).toBeDefined();
	});

	itOnPosix("does not claim cleanup for an observed detached descendant that closed the capture pipe", async () => {
		const result = await createDesktopLaunchEnvironmentResolver(
			environmentOptions({
				captureTimeoutMs: 400,
				cleanupTimeoutMs: 450,
				spawnCapture: (_executable, args, options) =>
					spawnSyntheticShell(
						args,
						`const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{},1400)'], {detached:true,stdio:'ignore'}); child.unref(); setTimeout(()=>{},2000);`,
						options,
					),
			}),
		)();
		expect(result).toMatchObject({
			source: "fallback",
			failureReason: "capture_timeout",
			processCleanup: "unconfirmed",
		});
	});

	itOnPosix("bounds unconfirmed cleanup when an escaped child still holds the capture fd", async () => {
		let channel: Readable | undefined;
		const result = await createDesktopLaunchEnvironmentResolver(
			environmentOptions({
				captureTimeoutMs: 400,
				cleanupTimeoutMs: 75,
				spawnCapture: (_executable, args, options) => {
					const fixture = spawnSyntheticShell(
						args,
						`
						const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(`
							const heartbeat = setInterval(() => {
								try { require('node:fs').writeSync(3, 'x'); } catch { process.exit(0); }
							}, 20);
							setTimeout(() => clearInterval(heartbeat), 2000);
						`)}], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 3] });
						child.unref();
					`,
						options,
					);
					const pipe = fixture.stdio[3];
					if (pipe instanceof Readable) channel = pipe;
					return fixture;
				},
			}),
		)();
		expect(result).toMatchObject({
			source: "fallback",
			failureReason: "capture_timeout",
			shellExitedBeforeTimeout: true,
			processCleanup: "unconfirmed",
		});
		expect(channel).toMatchObject({ readableEnded: false, destroyed: true });
	});

	itOnPosix("requires no cleanup if the supervisor executable could not start", async () => {
		const home = await mkdtemp(join(tmpdir(), "quarterdeck-missing-capture-"));
		try {
			const options = environmentOptions({ nodePath: join(home, "missing-node") });
			const result = await createDesktopLaunchEnvironmentResolver(options)();
			expect(result).toMatchObject({
				source: "fallback",
				failureReason: "capture_failed",
				processCleanup: "not_needed",
			});
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	itOnPosix("does not accept capture data if the supervisor exits unexpectedly", async () => {
		const result = await createDesktopLaunchEnvironmentResolver(
			environmentOptions({
				spawnCapture: (_executable, _args, options) =>
					spawnFixture(
						["-e", "require('node:fs').writeSync(3, 'CAPTURE_ONLY=not-imported\\0'); process.exit(0);"],
						options,
					),
			}),
		)();
		expect(result).toMatchObject({
			source: "fallback",
			failureReason: "capture_failed",
			processCleanup: "unconfirmed",
		});
		expect(result.environment.CAPTURE_ONLY).toBeUndefined();
	});
});
