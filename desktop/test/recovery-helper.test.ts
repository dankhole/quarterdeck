import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopRecoveryHelper, type DesktopRecoveryHelperOptions } from "../src/recovery-helper.js";

const children: ChildProcess[] = [];
const bundleRoot = join(tmpdir(), "synthetic-runtime");
const nodePath = join(bundleRoot, "bin", "node");
const cliPath = join(bundleRoot, "dist", "cli.js");
afterEach(async () => {
	vi.useRealTimers();
	await Promise.all(
		children.splice(0).map(async (child) => {
			if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
			const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
			child.kill("SIGKILL");
			await exited;
		}),
	);
});

function helper(mode = "recovered", overrides: Partial<DesktopRecoveryHelperOptions> = {}) {
	const spawnChild = vi.fn((executable, args, options) => {
		expect(options.env?.QUARTERDECK_DESKTOP_LAB_CONFIG).toBe(
			overrides.launch?.synthetic ? overrides.launch.labConfigPath : undefined,
		);
		expect(options.env?.QUARTERDECK_AGENT_LAB).toBe(
			overrides.launch?.synthetic && overrides.launch.labConfigPath && overrides.installationAdmission
				? "1"
				: undefined,
		);
		expect(executable).toBe(nodePath);
		expect(options.env?.QUARTERDECK_INSTALLATION_ID).toBe(overrides.installationAdmission?.installId);
		expect(options.env?.QUARTERDECK_INSTALLATION_SELECTOR_SHA256).toBe(
			overrides.installationAdmission?.selectorSha256,
		);
		expect(args).toEqual([cliPath, "recover", "--confirm-stopped"]);
		expect(options).toMatchObject({
			cwd: bundleRoot,
			stdio: overrides.installationAdmission
				? ["ignore", "ignore", "ignore", "ignore", overrides.installationAdmission.fd]
				: ["ignore", "ignore", "ignore"],
			shell: false,
			detached: process.platform === "win32" && Boolean(overrides.installationAdmission),
			env: { QUARTERDECK_STATE_HOME: "/synthetic/state", PROVIDER_SETTING: "retained" },
		});
		if (overrides.installationAdmission) {
			expect(options.env?.QUARTERDECK_INSTALLATION_LOCK_FD).toBe("4");
			expect(options.env?.QUARTERDECK_INSTALLATION_LOCK_PATH).toBe(overrides.installationAdmission.path);
		} else {
			expect(options.env?.QUARTERDECK_INSTALLATION_LOCK_FD).toBeUndefined();
			expect(options.env?.QUARTERDECK_INSTALLATION_LOCK_PATH).toBeUndefined();
		}
		for (const name of ["QUARTERDECK_DESKTOP_CHILD", "NODE_OPTIONS", "NODE_PATH", "DYLD_INSERT_LIBRARIES"]) {
			expect(options.env?.[name]).toBeUndefined();
		}
		const child = spawn(
			process.execPath,
			[fileURLToPath(new URL("./fixtures/recovery-helper.mjs", import.meta.url))],
			{
				...options,
				cwd: undefined,
				...(mode === "timeout" ? { stdio: ["ignore", "ignore", "ignore", "ipc"] as const } : {}),
			},
		);
		children.push(child);
		return child;
	});
	const options: DesktopRecoveryHelperOptions = {
		bundle: {
			root: bundleRoot,
			nodePath,
			cliPath,
			version: "0.12.8",
			buildId: "synthetic",
			sourceSha: "a".repeat(40),
			arch: process.arch,
		},
		launch: { synthetic: true, stateHome: "/synthetic/state", projectPath: "/synthetic/project" },
		environment: {
			...process.env,
			DESKTOP_RECOVERY_FIXTURE_MODE: mode,
			PROVIDER_SETTING: "retained",
			QUARTERDECK_STATE_HOME: "/untrusted/inherited-state",
			QUARTERDECK_DESKTOP_CHILD: "1",
			QUARTERDECK_DESKTOP_LAB_CONFIG: "/untrusted/lab.json",
			QUARTERDECK_AGENT_LAB: "1",
			NODE_OPTIONS: "--require /untrusted/inject.js",
			NODE_PATH: "/untrusted/modules",
			DYLD_INSERT_LIBRARIES: "/untrusted/inject.dylib",
			QUARTERDECK_INSTALLATION_ID: "untrusted",
			QUARTERDECK_INSTALLATION_SELECTOR_SHA256: "untrusted",
			QUARTERDECK_INSTALLATION_LOCK_FD: "99",
			QUARTERDECK_INSTALLATION_LOCK_PATH: "/untrusted/inherited.lock",
		},
		deadlineMs: 1000,
		terminationDeadlineMs: 100,
		spawnChild,
		...overrides,
	};
	return { owner: new DesktopRecoveryHelper(options), spawnChild };
}

describe("trusted desktop recovery helper", () => {
	it("passes validated synthetic admission without trusting the inherited lab path", async () => {
		const { owner } = helper("recovered", {
			launch: {
				synthetic: true,
				stateHome: "/synthetic/state",
				projectPath: "/synthetic/project",
				labConfigPath: "/synthetic/validated-lab.json",
			},
		});
		expect(await owner.run()).toBe("recovered");
	});
	it("does not grant native lab admission to a production launch", async () => {
		const { owner } = helper("recovered", {
			launch: {
				synthetic: false,
				stateHome: "/synthetic/state",
				projectPath: "/synthetic/project",
				labConfigPath: "/synthetic/ignored-lab.json",
			},
		});
		expect(await owner.run()).toBe("recovered");
	});
	it("inherits bundle admission before the maintenance command starts", async () => {
		const root = await mkdtemp(join(tmpdir(), "quarterdeck-recovery-admission-"));
		const path = join(root, "admission.lock");
		const file = await open(path, "wx", 0o600);
		try {
			const { owner } = helper("recovered", {
				installationAdmission: {
					fd: file.fd,
					path,
					installId: "a1823621-e01a-42ef-ba36-1200787d2c15",
					selectorSha256: "a".repeat(64),
				},
				launch: {
					synthetic: true,
					stateHome: "/synthetic/state",
					projectPath: "/synthetic/project",
					labConfigPath: "/synthetic/validated-lab.json",
				},
			});
			expect(await owner.run()).toBe("recovered");
		} finally {
			await file.close();
			await rm(root, { recursive: true, force: true });
		}
	});
	it("uses fixed bundled commands, trusted state home, sanitized environment, and actual exit", async () => {
		const { owner, spawnChild } = helper();
		const result = owner.run();
		expect(owner.isRunning()).toBe(true);
		expect(await owner.run()).toBe("unavailable");
		expect(await result).toBe("recovered");
		expect(owner.isRunning()).toBe(false);
		expect(spawnChild).toHaveBeenCalledOnce();
		expect(children[0]?.exitCode).toBe(0);
	});

	it("keeps recovery blocked on nonzero exit and spawn failure", async () => {
		expect(await helper("failed").owner.run()).toBe("failed");
		const fixture = helper("recovered", {
			spawnChild: () => {
				throw new Error("private environment contents");
			},
		});
		expect(await fixture.owner.run()).toBe("failed");
		expect(fixture.owner.isRunning()).toBe(false);
	});

	it.runIf(process.platform === "win32")("allows cold Windows recovery checks beyond 15 seconds", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const child = Object.assign(new EventEmitter(), { pid: 123, kill: vi.fn() });
		const fixture = helper("recovered", {
			deadlineMs: undefined,
			spawnChild: () => child as unknown as ChildProcess,
		});
		const result = fixture.owner.run();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(child.kill).not.toHaveBeenCalled();
		child.emit("exit", 0);
		expect(await result).toBe("recovered");
	});

	it("terminates only its newly spawned maintenance child and waits for actual exit on timeout", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const fixture = helper("timeout", { deadlineMs: 100 });
		const result = fixture.owner.run();
		const child = children[0];
		if (!child) throw new Error("Expected a spawned maintenance child");
		expect(await once(child, "message")).toEqual(["ready", undefined]);
		await vi.advanceTimersByTimeAsync(200);
		expect(await result).toBe("timed_out");
		expect(fixture.owner.isRunning()).toBe(false);
		expect(children[0]?.signalCode).toBe(process.platform === "win32" ? "SIGTERM" : "SIGKILL");
		expect(fixture.spawnChild).toHaveBeenCalledOnce();
	});

	it("keeps an unconfirmed maintenance child fenced after bounded cleanup", async () => {
		const child = Object.assign(new EventEmitter(), { pid: 123, kill: vi.fn(() => false) });
		const fixture = helper("timeout", {
			deadlineMs: 1,
			terminationDeadlineMs: 1,
			spawnChild: () => child as unknown as ChildProcess,
		});
		expect(await fixture.owner.run()).toBe("timed_out");
		expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
		expect(fixture.owner.isRunning()).toBe(true);
		expect(await fixture.owner.run()).toBe("unavailable");
		child.emit("exit", null);
		expect(fixture.owner.isRunning()).toBe(false);
	});
});
