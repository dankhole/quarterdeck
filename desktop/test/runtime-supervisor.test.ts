import { ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	desktopShutdownMessageSchema,
	desktopStartupMessageSchema,
	QUARTERDECK_DESKTOP_RUNTIME_PROTOCOL_VERSION,
} from "../../src/core/api/desktop-runtime-protocol.js";
import { QUARTERDECK_RUNTIME_PROTOCOL_VERSION } from "../../src/core/api/runtime-protocol.js";
import { WINDOWS_SHUTDOWN_LIMIT_MS } from "../../src/core/windows-process-timing.js";
import { DesktopQuitCoordinator } from "../src/quit-coordinator.js";
import {
	RuntimeSupervisor,
	type RuntimeSupervisorEvidence,
	type RuntimeSupervisorOptions,
} from "../src/runtime-supervisor.js";

const children: ChildProcess[] = [];
const bundleRoot = join(tmpdir(), "synthetic-runtime");
const nodePath = join(bundleRoot, "bin", "node");
const cliPath = join(bundleRoot, "dist", "cli.js");
const startupDeadlineMs = 500;
const shortDeadlineMs = 20;

beforeEach(() => {
	// Keep real child IPC and exit events, but don't race host scheduling against
	// supervisor deadlines. Advance the clock only when testing an expiry.
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(async () => {
	vi.useRealTimers();
	await Promise.all(
		children.splice(0).map(async (child) => {
			if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
			const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
			if (child.connected) child.disconnect();
			await exited;
		}),
	);
});

function supervisor(
	mode = "normal",
	throwObserver = false,
	installationAdmission?: RuntimeSupervisorOptions["installationAdmission"],
	labConfigPath?: string,
	{ threadpoolSize, controlledChild }: { threadpoolSize?: string; controlledChild?: ChildProcess } = {},
): {
	owner: RuntimeSupervisor;
	evidence: RuntimeSupervisorEvidence[];
	unexpected: Promise<void>;
	exitNotices: string[];
} {
	const evidence: RuntimeSupervisorEvidence[] = [];
	const exitNotices: string[] = [];
	let notifyUnexpected: () => void = () => undefined;
	const unexpected = new Promise<void>((resolve) => {
		notifyUnexpected = resolve;
	});
	const owner = new RuntimeSupervisor({
		bundle: {
			root: bundleRoot,
			nodePath,
			cliPath,
			version: "0.12.8",
			buildId: "synthetic",
			sourceSha: "a".repeat(40),
			arch: process.arch,
		},
		launch: {
			synthetic: true,
			stateHome: "/synthetic/state",
			projectPath: "/synthetic/project",
			hostSimulationConfigPath: "/synthetic/host.json",
			labConfigPath,
		},
		environment: {
			...Object.fromEntries(
				Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "UV_THREADPOOL_SIZE"),
			),
			UV_THREADPOOL_SIZE: threadpoolSize,
			DESKTOP_FIXTURE_MODE: mode,
			DESKTOP_FIXTURE_BROWSER_PROTOCOL: String(QUARTERDECK_RUNTIME_PROTOCOL_VERSION),
			DESKTOP_FIXTURE_RUNTIME_PROTOCOL: String(QUARTERDECK_DESKTOP_RUNTIME_PROTOCOL_VERSION),
			QUARTERDECK_INSTALLATION_ID: "untrusted",
			QUARTERDECK_INSTALLATION_SELECTOR_SHA256: "untrusted",
			QUARTERDECK_INSTALLATION_LOCK_FD: "99",
			QUARTERDECK_INSTALLATION_LOCK_PATH: "/untrusted/inherited.lock",
			QUARTERDECK_DESKTOP_LAB_CONFIG: "/untrusted/lab.json",
			QUARTERDECK_COMPANION_ASSETS_DIR: "/untrusted/assets",
		},
		installationAdmission,
		startupDeadlineMs,
		shutdownDeadlineMs: mode === "shutdown-timeout" ? shortDeadlineMs : undefined,
		spawnChild: (executable, args, options) => {
			if (controlledChild) return controlledChild;
			expect(options.env?.QUARTERDECK_DESKTOP_LAB_CONFIG).toBe(labConfigPath);
			expect(executable).toBe(nodePath);
			expect(options.env?.QUARTERDECK_INSTALLATION_ID).toBe(installationAdmission?.installId);
			expect(options.env?.QUARTERDECK_INSTALLATION_SELECTOR_SHA256).toBe(installationAdmission?.selectorSha256);
			if (args[1] === "recover") {
				expect(mode).toBe("maintenance");
				expect(args).toEqual([cliPath, "recover", "--confirm-stopped"]);
				expect(options.env?.QUARTERDECK_DESKTOP_CHILD).toBeUndefined();
				const child = spawn(
					process.execPath,
					[fileURLToPath(new URL("./fixtures/recovery-helper.mjs", import.meta.url))],
					{ ...options, cwd: undefined },
				);
				children.push(child);
				return child;
			}
			expect(options.env?.QUARTERDECK_COMPANION_ASSETS_DIR).toBeUndefined();
			expect(args.slice(0, 3)).toEqual(["--use-system-ca", cliPath, "--internal-runtime"]);
			expect(options.env?.UV_THREADPOOL_SIZE).toBe(threadpoolSize ?? "16");
			expect(args).not.toContain("--no-open");
			expect(args).toContain("--no-native-ui");
			expect(args).not.toContainEqual(expect.stringContaining("clientToken"));
			expect(options.env?.QUARTERDECK_STATE_HOME).toBe("/synthetic/state");
			expect(options.env?.QUARTERDECK_DESKTOP_CHILD).toBe("1");
			if (installationAdmission) {
				expect(options.stdio).toEqual(["pipe", "ignore", "ignore", "ipc", installationAdmission.fd]);
				expect(options.env?.QUARTERDECK_INSTALLATION_LOCK_FD).toBe("4");
				expect(options.env?.QUARTERDECK_INSTALLATION_LOCK_PATH).toBe(installationAdmission.path);
			} else {
				expect(options.env?.QUARTERDECK_INSTALLATION_LOCK_FD).toBeUndefined();
				expect(options.env?.QUARTERDECK_INSTALLATION_LOCK_PATH).toBeUndefined();
			}
			const child = spawn(
				mode === "spawn-failure" ? "/nonexistent/quarterdeck-desktop-test-node" : process.execPath,
				[fileURLToPath(new URL("./fixtures/runtime-helper.mjs", import.meta.url))],
				{ ...options, cwd: undefined },
			);
			children.push(child);
			return child;
		},
		onEvidence: (value) => {
			evidence.push(value);
			if (throwObserver) throw new Error("Synthetic observer failure.");
		},
		onUnexpectedExit: () => {
			exitNotices.push("unexpected");
			notifyUnexpected();
		},
		onLateCleanExit: () => exitNotices.push("late-clean"),
	});
	return { owner, evidence, unexpected, exitNotices };
}

// Force the ordering that real child processes can produce but cannot guarantee:
// process exit, delivery of buffered IPC, then close of the private channel.
function controlledStartup() {
	const send = vi.fn((_message: unknown, _callback?: (error: Error | null) => void) => true);
	const child = Object.assign(new ChildProcess(), { pid: 123, connected: true, send });
	const fixture = supervisor("normal", false, undefined, undefined, { controlledChild: child });
	const startup = fixture.owner.start();
	const { protocolVersion, startupId } = desktopStartupMessageSchema.parse(send.mock.calls[0]?.[0]);
	const refusal = {
		type: "quarterdeck:desktop-failed",
		protocolVersion,
		startupId,
		code: "recovery_custody_unconfirmed",
		message: "Synthetic refusal",
	};
	const ready = {
		type: "quarterdeck:desktop-ready",
		protocolVersion,
		startupId,
		runtimeOrigin: "http://127.0.0.1:12345",
		runtimeGeneration: randomUUID(),
		instanceId: "fixture",
		diagnosticInstanceId: randomUUID(),
		browserProtocolVersion: QUARTERDECK_RUNTIME_PROTOCOL_VERSION,
		packageVersion: "0.12.8",
		desktopBridgeVersion: 1,
		desktopTransportVersion: 1,
		ownership: "owned",
	};
	return { ...fixture, child, send, startup, refusal, ready };
}

describe("buffered private IPC during helper exit", () => {
	it("retains an exited startup until its typed refusal arrives, even if Quit races the drain", async () => {
		const { owner, child, startup, refusal, send } = controlledStartup();
		const rejected = expect(startup).rejects.toMatchObject({ code: refusal.code });
		child.emit("exit", 1, null);
		expect(owner.isRunning()).toBe(true);
		expect(owner.exitCleanupState()).toBe("stopping");
		expect(owner.canForceQuit()).toBe(false);
		await expect(owner.start()).rejects.toThrow("already running");
		expect(await owner.recoverPriorSessions()).toBe("unavailable");
		const quit = owner.stop();
		expect(send).toHaveBeenCalledOnce();
		child.emit("message", refusal);
		child.emit("close", 1, null);
		await rejected;
		expect(await quit).toMatchObject({ status: "incomplete", safeToReleaseOwnership: false });
		expect(owner.exitCleanupState()).toBe("recovery_refused");
		expect(owner.canForceQuit()).toBe(false);
	});

	it.each(["deadline", "ipc-error"])("preserves a refusal during cleanup after startup %s", async (cause) => {
		const { owner, child, startup, refusal, send } = controlledStartup();
		const rejected = expect(startup).rejects.toMatchObject({ code: refusal.code });
		if (cause === "deadline") await vi.advanceTimersByTimeAsync(startupDeadlineMs);
		else {
			child.emit("error", new Error("Synthetic IPC failure"));
			await Promise.resolve();
		}
		expect(send).toHaveBeenCalledTimes(2);
		child.emit("exit", 1, null);
		await vi.advanceTimersByTimeAsync(0);
		expect(owner.canForceQuit()).toBe(false);
		child.emit("message", refusal);
		child.emit("close", 1, null);
		await rejected;
		expect(owner.exitCleanupState()).toBe("recovery_refused");
	});

	it("retains a refusal that arrives after both UI waits expire without reopening admission", async () => {
		const { owner, child, startup, refusal, send } = controlledStartup();
		const rejected = expect(startup).rejects.toMatchObject({ code: "startup_failed" });
		await vi.advanceTimersByTimeAsync(startupDeadlineMs);
		await vi.advanceTimersToNextTimerAsync();
		await rejected;
		child.emit("exit", 1, null);
		expect(owner.canForceQuit()).toBe(false);
		const retry = owner.stop();
		child.emit("message", refusal);
		child.emit("close", 1, null);
		expect(await retry).toMatchObject({ status: "incomplete", safeToReleaseOwnership: false });
		expect(send).toHaveBeenCalledTimes(2);
		expect(owner.exitCleanupState()).toBe("recovery_refused");
		expect(owner.canForceQuit()).toBe(false);
	});

	it("requires a matching startup refusal before close", async () => {
		const { owner, child, startup, refusal, evidence } = controlledStartup();
		const rejected = expect(startup).rejects.toMatchObject({ code: "startup_failed" });
		child.emit("exit", 0, null);
		child.emit("message", { ...refusal, startupId: randomUUID() });
		child.emit("close", 0, null);
		child.emit("message", refusal);
		await rejected;
		expect(owner.exitCleanupState()).toBe("unconfirmed");
		expect(owner.canForceQuit()).toBe(true);
		expect(evidence.some(({ phase }) => phase === "ready")).toBe(false);
	});

	it("settles detachment if the attached relay reports owner loss while Quit is in transit", async () => {
		const { owner, child, startup, ready, exitNotices } = controlledStartup();
		child.emit("message", { ...ready, ownership: "attached", diagnosticInstanceId: null });
		await startup;
		const quit = owner.stop();
		child.emit("exit", 1, null);
		expect(owner.exitCleanupState()).toBe("stopping");
		child.emit("close", 1, null);
		expect(await quit).toMatchObject({ status: "clean" });
		expect(owner.canForceQuit()).toBe(false);
		expect(exitNotices).toEqual([]);
	});

	it.each(["callback", "throw"])("keeps observing attached exit after a connected send failure (%s)", async (mode) => {
		const { owner, child, startup, ready, send, exitNotices } = controlledStartup();
		child.emit("message", { ...ready, ownership: "attached", diagnosticInstanceId: null });
		await startup;
		send.mockImplementationOnce((_message, callback) => {
			if (mode === "throw") throw new Error("relay exiting");
			callback?.(new Error("relay exiting"));
			return false;
		});
		const quit = owner.stop();
		await vi.advanceTimersByTimeAsync(0);
		expect(owner.stop()).toBe(quit);
		expect(child.listenerCount("close")).toBe(1);
		child.emit("exit", 1, null);
		child.emit("close", 1, null);
		expect(await quit).toMatchObject({ status: "clean" });
		expect(exitNotices).toEqual([]);
		expect(send).toHaveBeenCalledTimes(2);
		expect(child.listenerCount("close")).toBe(0);
	});

	it("retains an exiting relay across the wait deadline until its channel drains", async () => {
		const { owner, child, startup, ready, send, exitNotices } = controlledStartup();
		child.emit("message", { ...ready, ownership: "attached", diagnosticInstanceId: null });
		await startup;
		send.mockImplementationOnce(() => {
			throw new Error("send failed");
		});
		const first = owner.stop();
		child.emit("exit", 1, null);
		await vi.advanceTimersToNextTimerAsync();
		expect(await first).toMatchObject({ status: "incomplete", reasons: ["deadline"] });
		expect(owner.exitCleanupState()).toBe("stopping");
		child.emit("close", 1, null);
		await vi.advanceTimersByTimeAsync(0);
		expect(exitNotices).toEqual(["late-clean"]);
		expect(owner.exitCleanupState()).toBe("clean");
	});

	it("bounds a failed detach send to a live relay and allows a fresh attempt", async () => {
		const { owner, child, startup, ready, send } = controlledStartup();
		child.emit("message", { ...ready, ownership: "attached", diagnosticInstanceId: null });
		await startup;
		send.mockImplementationOnce(() => {
			throw new Error("send failed");
		});
		const first = owner.stop();
		await vi.advanceTimersToNextTimerAsync();
		expect(await first).toMatchObject({ status: "incomplete", reasons: ["deadline"] });
		expect(owner.canForceQuit()).toBe(false);
		expect(child.listenerCount("close")).toBe(0);
		const retry = owner.stop();
		expect(send).toHaveBeenCalledTimes(3);
		child.emit("exit", 0, null);
		child.emit("close", 0, null);
		expect(await retry).toMatchObject({ status: "clean" });
	});

	it("does not publish readiness buffered behind exit", async () => {
		const { owner, child, startup, ready } = controlledStartup();
		child.emit("exit", 0, null);
		child.emit("message", ready);
		child.emit("close", 0, null);
		await expect(startup).rejects.toThrow();
		expect(owner.hostEffectIdentity()).toBeNull();
		expect(owner.exitCleanupState()).toBe("unconfirmed");
	});

	it.each([
		[0, true, "clean"],
		[0, false, "incomplete"],
		[1, true, "incomplete"],
	] as const)("classifies late shutdown after exit %i with receipt %s as %s", async (code, receipt, expected) => {
		const { owner, child, startup, ready, send, exitNotices } = controlledStartup();
		child.emit("message", ready);
		await startup;
		const first = owner.stop();
		const request = desktopShutdownMessageSchema.parse(send.mock.calls[1]?.[0]);
		await vi.advanceTimersToNextTimerAsync();
		expect(await first).toMatchObject({ reasons: ["deadline"] });
		child.emit("exit", code, null);
		await vi.advanceTimersByTimeAsync(0);
		expect(owner.exitCleanupState()).toBe("stopping");
		expect(owner.canForceQuit()).toBe(false);
		const retry = owner.stop();
		if (receipt)
			child.emit("message", {
				...request,
				type: "quarterdeck:desktop-shutdown-result",
				outcome: { status: "clean", safeToExit: true, safeToReleaseOwnership: true },
				persistenceSettled: true,
			});
		child.emit("close", code, null);
		expect(await retry).toMatchObject({ status: expected });
		expect(send).toHaveBeenCalledTimes(2);
		expect(owner.exitCleanupState()).toBe(expected === "clean" ? "clean" : "unconfirmed");
		expect(exitNotices).toEqual([]);
	});
});

describe("private bundled runtime supervision", () => {
	it("preserves an explicit Node thread-pool size", async () => {
		const { owner } = supervisor("normal", false, undefined, undefined, { threadpoolSize: "8" });
		await owner.start();
		expect(await owner.stop()).toMatchObject({ status: "clean" });
	});
	it("passes only the validated lab configuration to a noncanonical bundled Node wrapper", async () => {
		const { owner } = supervisor("normal", false, undefined, "/synthetic/validated-lab.json");
		await owner.start();
		expect(await owner.stop()).toMatchObject({ status: "clean" });
	});
	it("inherits installation admission before helper startup and retains it after the parent closes its copy", async () => {
		const root = await mkdtemp(join(tmpdir(), "quarterdeck-desktop-admission-"));
		const path = join(root, "admission.lock");
		const file = await open(path, "wx", 0o600);
		try {
			const { owner } = supervisor("normal", false, {
				fd: file.fd,
				path,
				installId: "a1823621-e01a-42ef-ba36-1200787d2c15",
				selectorSha256: "a".repeat(64),
			});
			await owner.start();
			await file.close();
			expect(await owner.stop()).toMatchObject({ status: "clean" });
		} finally {
			await file.close();
			await rm(root, { recursive: true, force: true });
		}
	});
	it("fences runtime start until the maintenance helper actually exits", async () => {
		const { owner } = supervisor("maintenance");
		const recovery = owner.recoverPriorSessions();
		expect(owner.isRecoveryRunning()).toBe(true);
		await expect(owner.start()).rejects.toThrow("recovery check is still running");
		expect(await recovery).toBe("recovered");
		expect(owner.isRecoveryRunning()).toBe(false);
		await owner.start();
		expect(await owner.stop()).toMatchObject({ status: "clean" });
	});
	it("preserves lifecycle ownership when an evidence observer throws", async () => {
		const { owner } = supervisor("normal", true);
		await owner.start();
		expect(await owner.stop()).toMatchObject({ status: "clean" });
		expect(owner.isRunning()).toBe(false);
	});
	it("uses private IPC readiness and requires confirmed quiescence plus process exit", async () => {
		const { owner, evidence } = supervisor();
		const ready = await owner.start();
		expect(await owner.recoverPriorSessions()).toBe("unavailable");
		expect(ready.origin).toBe("http://127.0.0.1:12345");
		expect(ready.clientToken).toMatch(/^[a-zA-Z0-9_-]{43}$/);
		expect(JSON.stringify(evidence)).not.toContain(ready.clientToken);
		await expect(owner.start()).rejects.toThrow("already running");
		expect(await owner.stop()).toEqual({ status: "clean", safeToExit: true, safeToReleaseOwnership: true });
		expect(owner.isRunning()).toBe(false);
		expect(owner.exitCleanupState()).toBe("clean");
		expect(owner.canForceQuit()).toBe(false);
		expect(evidence.map((value) => value.phase)).toEqual(["starting", "ready", "stopping", "stopped"]);
	});

	it.each(["no-ack", "contradictory-clean"])(
		"does not equate a zero exit code with a successful shutdown for %s",
		async (mode) => {
			const { owner } = supervisor(mode);
			await owner.start();
			expect(await owner.stop()).toMatchObject({
				status: "incomplete",
				safeToExit: false,
				reasons: ["processes_unconfirmed"],
			});
			expect(owner.exitCleanupState()).toBe("unconfirmed");
		},
	);

	it("keeps a failed quiescence report actionable without pretending the helper stopped", async () => {
		const { owner } = supervisor("incomplete");
		await owner.start();
		expect(await owner.stop()).toMatchObject({ status: "incomplete", reasons: ["persistence_failed"] });
		expect(owner.isRunning()).toBe(true);
		expect(owner.exitCleanupState()).toBe("stopping");
		expect(owner.canForceQuit()).toBe(false);
	});

	it("permits explicit app abandonment only with a matching settled-persistence receipt", async () => {
		const { owner } = supervisor("incomplete-settled");
		await owner.start();
		expect(owner.canForceQuit()).toBe(false);
		expect(await owner.stop()).toMatchObject({
			status: "incomplete",
			safeToExit: false,
			safeToReleaseOwnership: false,
		});
		expect(owner.isRunning()).toBe(true);
		expect(owner.exitCleanupState()).toBe("stopping");
		expect(owner.canForceQuit()).toBe(true);
	});

	it.each(["incomplete-unsettled", "incomplete-wrong-identity", "shutdown-timeout"])(
		"does not permit app abandonment for %s",
		async (mode) => {
			const { owner } = supervisor(mode);
			await owner.start();
			const shutdown = owner.stop();
			if (mode === "shutdown-timeout") await vi.advanceTimersByTimeAsync(shortDeadlineMs);
			expect(await shutdown).toMatchObject({
				status: "incomplete",
				reasons: [mode === "shutdown-timeout" ? "deadline" : "persistence_failed"],
			});
			expect(owner.isRunning()).toBe(true);
			expect(owner.canForceQuit()).toBe(false);
		},
	);

	it("allows the Windows cleanup budget and exit time before expiring the default wait", async () => {
		const { owner, exitNotices } = supervisor("late-clean");
		await owner.start();
		const child = children[0];
		if (!child) throw new Error("Expected a spawned runtime helper");
		const pending = once(child, "message");
		const shutdown = owner.stop();
		await pending;
		await vi.advanceTimersByTimeAsync(process.platform === "win32" ? WINDOWS_SHUTDOWN_LIMIT_MS + 1 : 14_999);
		expect(owner.stop()).toBe(shutdown);
		child.send({ type: "fixture:release-shutdown" });
		expect(await shutdown).toMatchObject({ status: "clean" });
		expect(exitNotices).toEqual([]);
	});

	it("retires a late clean exit without reporting a crash or authorizing force during IPC drain", async () => {
		const { owner, exitNotices } = supervisor("late-clean");
		await owner.start();
		const child = children[0];
		if (!child) throw new Error("Expected a spawned runtime helper");
		const pending = once(child, "message");
		const shutdown = owner.stop();
		expect((await pending)[0]).toEqual({ type: "fixture:pending", shutdownAttempts: 1 });
		await vi.advanceTimersToNextTimerAsync();
		expect(await shutdown).toMatchObject({ status: "incomplete", reasons: ["deadline"] });
		expect(owner.exitCleanupState()).toBe("stopping");
		expect(owner.canForceQuit()).toBe(false);
		const closed = once(child, "close");
		const atExit = vi.fn(() => [owner.exitCleanupState(), owner.canForceQuit(), owner.isRunning()]);
		child.once("exit", atExit);
		child.send({ type: "fixture:release-shutdown" });
		await closed;
		// If the receipt trailed exit, close itself settles the request.
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(atExit).toHaveReturnedWith(["stopping", false, true]);
		expect(exitNotices).toEqual(["late-clean"]);
		expect(owner.exitCleanupState()).toBe("clean");
		expect(await owner.stop()).toMatchObject({ status: "clean" });
		expect(owner.canForceQuit()).toBe(false);
	});

	it("keeps a late zero exit without a matching receipt unconfirmed after IPC drains", async () => {
		const { owner, exitNotices, unexpected } = supervisor("no-ack");
		await owner.start();
		const shutdown = owner.stop();
		// Expire synchronously before the child exit can be delivered.
		vi.advanceTimersToNextTimer();
		expect(await shutdown).toMatchObject({ reasons: ["deadline"] });
		expect(owner.canForceQuit()).toBe(false);
		await unexpected;
		expect(exitNotices).toEqual(["unexpected"]);
		expect(owner.exitCleanupState()).toBe("unconfirmed");
		expect(await owner.stop()).toMatchObject({ reasons: ["processes_unconfirmed"] });
	});

	it("renews only the bounded wait across Quit retries and consumes the original authenticated receipt", async () => {
		const { owner, evidence, exitNotices } = supervisor("late-clean");
		await owner.start();
		const child = children[0];
		if (!child) throw new Error("Expected a spawned runtime helper");
		const send = vi.spyOn(child, "send");
		const pending = once(child, "message");
		const first = owner.stop();
		expect((await pending)[0]).toEqual({ type: "fixture:pending", shutdownAttempts: 1 });
		await vi.advanceTimersToNextTimerAsync();
		expect(await first).toMatchObject({ reasons: ["deadline"] });
		const retry = owner.stop();
		expect(retry).not.toBe(first);
		expect(owner.stop()).toBe(retry);
		await vi.advanceTimersToNextTimerAsync();
		expect(await retry).toMatchObject({ reasons: ["deadline"] });
		const finalWait = owner.stop();
		expect(owner.canForceQuit()).toBe(false);
		expect(send).toHaveBeenCalledOnce();
		child.send({ type: "fixture:release-shutdown" });
		expect(await finalWait).toMatchObject({ status: "clean" });
		expect(owner.exitCleanupState()).toBe("clean");
		expect(exitNotices).toEqual([]);
		expect(evidence.map(({ phase }) => phase)).toEqual(["starting", "ready", "stopping", "stopped"]);
	});

	it("never publishes delayed readiness after a startup Quit receives an incomplete result", async () => {
		const { owner, evidence } = supervisor("late-ready");
		const startup = owner.start();
		const child = children[0];
		if (!child) throw new Error("Expected a spawned runtime helper");
		expect(await owner.stop()).toMatchObject({ status: "incomplete" });
		expect(owner.canForceQuit()).toBe(false);
		child.send({ type: "fixture:release-startup" });
		await expect(startup).rejects.toThrow("interrupted");
		expect(evidence.some(({ phase }) => phase === "ready")).toBe(false);
		expect(owner.exitCleanupState()).toBe("stopping");
		expect(await owner.control("get-quit-summary")).toBeNull();
		expect(owner.canForceQuit()).toBe(true);
	});

	it.each([
		["late-ready", true],
		["late-ready-attached", false],
		["late-ready-mismatch", false],
		["late-ready-unsettled", false],
	] as const)("uses %s after startup expiry only for validated cleanup ownership", async (mode, canForce) => {
		const { owner, evidence } = supervisor(mode);
		const rejected = expect(owner.start()).rejects.toThrow("could not become ready");
		const child = children[0];
		if (!child) throw new Error("Expected a spawned runtime helper");
		await vi.advanceTimersByTimeAsync(startupDeadlineMs);
		await rejected;
		expect(owner.canForceQuit()).toBe(false);
		const reply = once(child, "message");
		child.send({ type: "fixture:release-startup" });
		expect((await reply)[0]).toMatchObject({ type: "quarterdeck:desktop-ready" });
		expect(owner.canForceQuit()).toBe(canForce);
		expect(owner.exitCleanupState()).toBe("stopping");
		expect(owner.hostEffectIdentity()).toBeNull();
		expect(await owner.control("get-quit-summary")).toBeNull();
		expect(evidence.every(({ phase, generation }) => phase !== "ready" && generation === null)).toBe(true);
	});

	it("revokes settled proof during retry and still accepts a later clean shutdown", async () => {
		const { owner } = supervisor("retry-clean");
		await owner.start();
		expect(await owner.stop()).toMatchObject({ status: "incomplete" });
		expect(owner.canForceQuit()).toBe(true);
		const retry = owner.stop();
		expect(owner.canForceQuit()).toBe(false);
		expect(await retry).toMatchObject({ status: "clean", safeToReleaseOwnership: true });
		expect(owner.exitCleanupState()).toBe("clean");
		expect(owner.canForceQuit()).toBe(false);
	});

	it("keeps normal Quit retry usable across the live helper and frontend lease", async () => {
		const { owner } = supervisor("retry-clean");
		const runtime = await owner.start();
		const getSummary = vi.fn(async () => {
			const result = await owner.control("get-quit-summary");
			return result?.method === "get-quit-summary" ? result : null;
		});
		const confirmForce = vi.fn(async () => false);
		const quit = new DesktopQuitCoordinator({
			needsFrontendPreflight: () => true,
			cleanupState: () => owner.exitCleanupState(),
			canForceQuit: () => owner.canForceQuit(),
			preflight: async () => ({
				requestId: "synthetic-seal",
				runtimeGeneration: runtime.generation,
				decision: "ready",
				status: {
					dirtyEditorCount: 0,
					activeSessionCount: 0,
					needsInputSessionCount: 0,
					runtimeConnected: owner.exitCleanupState() === "running",
				},
			}),
			isSealValid: () => true,
			releasePreflight: vi.fn(),
			getSummary,
			stop: () => owner.stop(),
			confirmSessions: async () => true,
			confirmUnconfirmedExit: confirmForce,
			inform: async () => undefined,
			onStopping: vi.fn(),
		});
		expect(await quit.request("quit")).toEqual({ kind: "cancelled" });
		expect(owner.isRunning()).toBe(true);
		expect(confirmForce).toHaveBeenCalledOnce();
		expect(await quit.request("quit")).toEqual({ kind: "clean" });
		expect(getSummary).not.toHaveBeenCalled();
		expect(owner.isRunning()).toBe(false);
	});

	it("rejects readiness from another launch and shuts down its actual helper", async () => {
		const { owner, evidence } = supervisor("wrong-startup");
		const startup = owner.start();
		const child = children[0];
		if (!child) throw new Error("Expected a spawned runtime helper");
		await Promise.all([
			expect(startup).rejects.toThrow("could not become ready"),
			once(child, "message").then(async ([message]) => {
				expect(message).toMatchObject({ type: "quarterdeck:desktop-ready" });
				await vi.advanceTimersByTimeAsync(startupDeadlineMs);
			}),
		]);
		expect(owner.isRunning()).toBe(false);
		expect(evidence.some((item) => item.phase === "ready")).toBe(false);
	});

	it("reports unexpected helper loss once after readiness", async () => {
		const { owner, unexpected } = supervisor("unexpected-exit");
		await owner.start();
		await unexpected;
		expect(owner.isRunning()).toBe(false);
		expect(await owner.stop()).toMatchObject({ status: "incomplete", reasons: ["processes_unconfirmed"] });
		expect(owner.exitCleanupState()).toBe("unconfirmed");
		expect(owner.canForceQuit()).toBe(true);
	});
	it("accepts only matching private control replies and bounds unavailable controls", async () => {
		const { owner } = supervisor();
		expect(await owner.control("get-quit-summary")).toBeNull();
		await owner.start();
		expect(await owner.control("get-quit-summary")).toEqual({
			method: "get-quit-summary",
			owned: true,
			liveProcessCount: 2,
			pendingLaunches: false,
		});
		await owner.stop();
		expect(await owner.control("get-quit-summary")).toBeNull();
		const timeout = supervisor("control-timeout").owner;
		await timeout.start();
		const control = timeout.control("get-quit-summary", shortDeadlineMs);
		await vi.advanceTimersByTimeAsync(shortDeadlineMs);
		expect(await control).toBeNull();
		await timeout.stop();
	});
	it.each(["recovery_custody_unconfirmed", "prior_processes_live", "recovery_evidence_unverifiable"])(
		"distinguishes an exited %s refusal from both clean shutdown and force quit",
		async (code) => {
			const { owner } = supervisor(`refusal:${code}`);
			const rejected = expect(owner.start()).rejects.toMatchObject({ code });
			const child = children[0];
			if (!child) throw new Error("Expected a spawned runtime helper");
			await once(child, "message");
			expect(owner.exitCleanupState()).not.toBe("recovery_refused");
			const stop = owner.stop();
			await rejected;
			expect(await stop).toMatchObject({ status: "incomplete" });
			expect(owner.isRunning()).toBe(false);
			expect(owner.exitCleanupState()).toBe("recovery_refused");
			expect(owner.canForceQuit()).toBe(false);
			expect(await owner.stop()).toMatchObject({ status: "incomplete", safeToReleaseOwnership: false });
		},
	);

	it("allows safe Quit after a child spawn failed without ever creating a process", async () => {
		const { owner } = supervisor("spawn-failure");
		await expect(owner.start()).rejects.toThrow();
		expect(await owner.stop()).toMatchObject({ status: "clean", safeToExit: true });
	});

	it("does not claim shutdown authority over an attached CLI owner when its relay exits", async () => {
		const { owner, unexpected } = supervisor("attached-exit");
		await owner.start();
		await unexpected;
		expect(await owner.stop()).toMatchObject({ status: "clean", safeToExit: true });
	});
});
