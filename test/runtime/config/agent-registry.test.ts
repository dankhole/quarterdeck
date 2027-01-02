import type { ChildProcess, ExecFileException } from "node:child_process";
import { extname } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const commandDiscoveryMocks = vi.hoisted(() => ({
	findWindowsDisplayCommand: vi.fn(),
	isBinaryAvailableOnPath: vi.fn(),
	resolveWindowsBinaryPath: vi.fn(),
}));
const childProcessMocks = vi.hoisted(() => ({
	execFile: vi.fn(),
	// Populated with the real `execFile` below so specific tests can prove real
	// child-process timing behavior without disabling this file's module mock.
	realExecFile: null as unknown as typeof import("node:child_process").execFile,
}));

vi.mock("../../../src/core/command-discovery.js", () => ({
	findWindowsDisplayCommand: commandDiscoveryMocks.findWindowsDisplayCommand,
	isBinaryAvailableOnPath: commandDiscoveryMocks.isBinaryAvailableOnPath,
	resolveWindowsBinaryPath: commandDiscoveryMocks.resolveWindowsBinaryPath,
}));
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	childProcessMocks.realExecFile = actual.execFile;
	return {
		...actual,
		execFile: childProcessMocks.execFile,
	};
});

import {
	AGENT_AVAILABILITY_DISPLAY_TTL_MS,
	buildRuntimeConfigResponse as buildRuntimeConfigResponseWithCapabilities,
	detectInstalledCommands,
	LAUNCH_AGENT_AVAILABILITY_FRESH_MS,
	parseCodexFeaturesListOutput,
	resetAgentAvailabilityCache,
	resolveAgentCommand,
	resolveAgentCommandForLaunch,
	runProbeCommand,
	setAgentAvailabilityDiagnosticSink,
	setAgentProbeTimeoutMsForTests,
	setBinaryIdentityResolverForTests,
	waitForPendingAgentAvailabilityProbes,
} from "../../../src/config";
import { getRuntimeAgentCatalogEntry, RECOMMENDED_PI_VERSION, SUPPORTED_PI_VERSIONS } from "../../../src/core";
import { runtimeConfigResponseSchema, runtimeConfigSaveRequestSchema } from "../../../src/core/api/config";
import { installRuntimeProcessLaunchAdmission } from "../../../src/core/runtime-process-launch-admission.js";
import { createTestRuntimeConfigState } from "../../utilities/runtime-config-factory";

function buildRuntimeConfigResponse(
	runtimeConfig: Parameters<typeof buildRuntimeConfigResponseWithCapabilities>[0],
	runtimeCapabilities: Parameters<typeof buildRuntimeConfigResponseWithCapabilities>[1] = {
		nativeUiAvailable: true,
		hostIntegrationMode: "native",
	},
) {
	return buildRuntimeConfigResponseWithCapabilities(runtimeConfig, runtimeCapabilities);
}

type ExecFileCallback = (error: ExecFileException | null, stdout: string, stderr: string) => void;

function readExecFileCallback(args: unknown[]): ExecFileCallback {
	const callback = args.at(-1);
	if (typeof callback !== "function") {
		throw new Error("execFile mock expected a callback");
	}
	return callback as ExecFileCallback;
}

function mockSuccessfulAgentProbe(): void {
	childProcessMocks.execFile.mockImplementation((binary: string, args: string[], ...rest: unknown[]) => {
		const callback = readExecFileCallback(rest);
		const normalizedBinary = binary.replaceAll("\\", "/").toLowerCase();
		if (args[0] === "--version") {
			if (normalizedBinary === "claude" || normalizedBinary.endsWith("/claude.exe")) {
				callback(null, "2.1.198 (Claude Code)\n", "");
				return {} as ChildProcess;
			}
			callback(
				null,
				normalizedBinary === "pi" || normalizedBinary.endsWith("/pi.exe")
					? `${RECOMMENDED_PI_VERSION}\n`
					: "0.157.0\n",
				"",
			);
			return {} as ChildProcess;
		}
		if (args[0] === "features" && args[1] === "list") {
			callback(null, "hooks                                stable             true\n", "");
			return {} as ChildProcess;
		}
		callback(null, "", "");
		return {} as ChildProcess;
	});
}

beforeEach(() => {
	vi.useRealTimers();
	resetAgentAvailabilityCache();
	setAgentAvailabilityDiagnosticSink(null);
	// This file's fake-timer tests advance by a fixed 3_001ms to clear the probe
	// timeout; pin that timeout to match instead of the production default so
	// those advances don't depend on (and don't have to track) that default.
	setAgentProbeTimeoutMsForTests(3_000);
	// Stub out real PATH/filesystem identity resolution with a stable value so
	// every test's cache behavior depends only on the mocked probe/TTL, not on
	// whatever claude/codex/pi binaries happen to exist on the host machine.
	// Tests proving identity-change invalidation override this per-call.
	setBinaryIdentityResolverForTests((binary) => ({ path: `/fake/${binary}`, mtimeMs: 0 }));
	commandDiscoveryMocks.findWindowsDisplayCommand
		.mockReset()
		.mockImplementation(async (binary: string) =>
			commandDiscoveryMocks.isBinaryAvailableOnPath(binary) ? `C:\\tools\\${binary}.exe` : null,
		);
	commandDiscoveryMocks.isBinaryAvailableOnPath.mockReset();
	commandDiscoveryMocks.isBinaryAvailableOnPath.mockReturnValue(false);
	commandDiscoveryMocks.resolveWindowsBinaryPath.mockReset();
	commandDiscoveryMocks.resolveWindowsBinaryPath.mockImplementation((binary: string) => ({
		extension: ".exe",
		path: `C:\\tools\\${binary}.exe`,
	}));
	childProcessMocks.execFile.mockReset();
	mockSuccessfulAgentProbe();
	delete process.env.QUARTERDECK_DEBUG_MODE;
	delete process.env.DEBUG_MODE;
	delete process.env.debug_mode;
});

afterEach(() => {
	setAgentProbeTimeoutMsForTests(null);
	setBinaryIdentityResolverForTests(null);
});

describe("agent-registry", () => {
	it("does one asynchronous Windows display lookup per command and refreshes on each read", async () => {
		const original = process.platform;
		try {
			Object.defineProperty(process, "platform", { value: "win32" });
			const config = createTestRuntimeConfigState({ selectedAgentId: "codex" });
			commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
			const first = await buildRuntimeConfigResponse(config);
			expect(first.effectiveCommand).toBe(first.agents.find((agent) => agent.id === "codex")?.command);
			expect(first.textGenerationAvailable).toBe(true);
			commandDiscoveryMocks.findWindowsDisplayCommand.mockClear().mockResolvedValue(null);
			commandDiscoveryMocks.isBinaryAvailableOnPath.mockClear();
			const second = await buildRuntimeConfigResponse(config);
			expect(second.detectedCommands).toEqual([]);
			expect(commandDiscoveryMocks.findWindowsDisplayCommand.mock.calls.map(([binary]) => binary).sort()).toEqual([
				"claude",
				"codex",
				"npx",
				"pi",
			]);
			expect(commandDiscoveryMocks.isBinaryAvailableOnPath).not.toHaveBeenCalled();
		} finally {
			Object.defineProperty(process, "platform", { value: original });
		}
	});

	it("drains the complete version-to-feature sequence before shutdown process admission closes", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
		let versionCallback!: ExecFileCallback;
		let featureCallback!: ExecFileCallback;
		childProcessMocks.execFile.mockImplementation((_binary: string, args: string[], ...rest: unknown[]) => {
			if (args[0] === "--version") versionCallback = readExecFileCallback(rest);
			else featureCallback = readExecFileCallback(rest);
			return {} as ChildProcess;
		});
		const probing = resolveAgentCommandForLaunch(createTestRuntimeConfigState({ selectedAgentId: "codex" }));
		await vi.waitFor(() => expect(versionCallback).toBeTypeOf("function"));
		const finished = vi.fn();
		const draining = waitForPendingAgentAvailabilityProbes().then(finished);
		versionCallback(null, "0.157.0\n", "");
		await vi.waitFor(() => expect(featureCallback).toBeTypeOf("function"));
		expect(finished).not.toHaveBeenCalled();
		featureCallback(null, "hooks                                stable             true\n", "");
		await Promise.all([probing, draining]);
		expect(finished).toHaveBeenCalledOnce();
	});
	it("refuses configured executable availability probes before spawning", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
		const release = installRuntimeProcessLaunchAdmission({
			beforeSpawn: () => {
				throw new Error("Custody admission refused");
			},
		});
		try {
			await expect(
				resolveAgentCommandForLaunch(createTestRuntimeConfigState({ selectedAgentId: "codex" })),
			).rejects.toMatchObject({ reason: "probe_failed" });
			expect(childProcessMocks.execFile).not.toHaveBeenCalled();
		} finally {
			release();
		}
	});
	it("keeps Pi setup instructions pinned to the validated runtime version", () => {
		const piCatalogEntry = getRuntimeAgentCatalogEntry("pi");

		expect(piCatalogEntry?.installCommand).toContain(`@earendil-works/pi-coding-agent@${RECOMMENDED_PI_VERSION}`);
		expect(piCatalogEntry?.installUrl).toContain(`/v/${RECOMMENDED_PI_VERSION}`);
	});

	it("detects installed commands from the inherited PATH", () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "claude");

		const detected = detectInstalledCommands();

		expect(detected).toEqual(["claude"]);
		expect(commandDiscoveryMocks.isBinaryAvailableOnPath).toHaveBeenCalledTimes(4);
	});

	it("treats shell-only agents as unavailable", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "npx");

		const resolved = await resolveAgentCommand(createTestRuntimeConfigState({ selectedAgentId: "claude" }));

		expect(resolved).toBeNull();
		const response = await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "claude" }));
		expect(response.selectedAgentId).toBe("claude");
		expect(response.agents.find((agent) => agent.id === "claude")).toMatchObject({
			configured: true,
			installed: false,
			status: "missing",
			availabilityReason: "missing",
			statusMessage: expect.stringContaining("was not found on Quarterdeck's PATH"),
		});
	});

	it("disables Claude when the detected version is below the supported floor", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "claude");
		childProcessMocks.execFile.mockImplementation((_binary: string, args: string[], ...rest: unknown[]) => {
			const callback = readExecFileCallback(rest);
			if (args[0] === "--version") {
				callback(null, "2.1.197 (Claude Code)\n", "");
				return {} as ChildProcess;
			}
			callback(null, "", "");
			return {} as ChildProcess;
		});

		const resolved = await resolveAgentCommand(createTestRuntimeConfigState({ selectedAgentId: "claude" }));
		const response = await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "claude" }));
		const claude = response.agents.find((agent) => agent.id === "claude");

		expect(resolved).toBeNull();
		expect(claude?.installed).toBe(false);
		expect(claude?.status).toBe("upgrade_required");
		expect(claude?.statusMessage).toContain("2.1.198");
	});

	it("disables Claude when its version cannot be determined", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "claude");
		childProcessMocks.execFile.mockImplementation((_binary: string, args: string[], ...rest: unknown[]) => {
			const callback = readExecFileCallback(rest);
			if (args[0] === "--version") {
				callback(null, "Claude Code\n", "");
				return {} as ChildProcess;
			}
			callback(null, "", "");
			return {} as ChildProcess;
		});

		const resolved = await resolveAgentCommand(createTestRuntimeConfigState({ selectedAgentId: "claude" }));
		const response = await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "claude" }));
		const claude = response.agents.find((agent) => agent.id === "claude");

		expect(resolved).toBeNull();
		expect(claude?.installed).toBe(false);
		expect(claude?.status).toBe("upgrade_required");
		expect(claude?.statusMessage).toContain("2.1.198");
	});

	it("disables Codex when the detected version is below the supported floor", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
		childProcessMocks.execFile.mockImplementation((_binary: string, args: string[], ...rest: unknown[]) => {
			const callback = readExecFileCallback(rest);
			if (args[0] === "--version") {
				callback(null, "0.156.0\n", "");
				return {} as ChildProcess;
			}
			if (args[0] === "features" && args[1] === "list") {
				callback(null, "hooks                                stable             true\n", "");
				return {} as ChildProcess;
			}
			callback(null, "", "");
			return {} as ChildProcess;
		});

		const resolved = await resolveAgentCommand(createTestRuntimeConfigState({ selectedAgentId: "codex" }));
		const response = await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "codex" }));
		const codex = response.agents.find((agent) => agent.id === "codex");

		expect(resolved).toBeNull();
		expect(codex?.installed).toBe(false);
		expect(codex?.status).toBe("upgrade_required");
		expect(codex?.statusMessage).toContain("0.157.0");
		await expect(
			resolveAgentCommandForLaunch(createTestRuntimeConfigState({ selectedAgentId: "codex" })),
		).rejects.toMatchObject({ reason: "unsupported_version", transient: false });
	});

	it("allows Codex 0.157.0 launches with native Interrupt hook support", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");

		await expect(
			resolveAgentCommandForLaunch(createTestRuntimeConfigState({ selectedAgentId: "codex" })),
		).resolves.toMatchObject({ agentId: "codex" });
	});

	it("caches availability probes across repeated config loads", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");

		await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "codex" }));
		await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "codex" }));

		const versionCalls = childProcessMocks.execFile.mock.calls.filter((call) => call[1]?.[0] === "--version");
		const featuresCalls = childProcessMocks.execFile.mock.calls.filter(
			(call) => call[1]?.[0] === "features" && call[1]?.[1] === "list",
		);
		expect(versionCalls).toHaveLength(1);
		expect(featuresCalls).toHaveLength(1);
	});

	it("dedupes concurrent Codex availability probes", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
		childProcessMocks.execFile.mockImplementation((_binary: string, args: string[], ...rest: unknown[]) => {
			const callback = readExecFileCallback(rest);
			setTimeout(() => {
				if (args[0] === "--version") {
					callback(null, "0.157.0\n", "");
					return;
				}
				if (args[0] === "features" && args[1] === "list") {
					callback(null, "hooks                                stable             true\n", "");
					return;
				}
				callback(null, "", "");
			}, 0);
			return {} as ChildProcess;
		});

		await Promise.all([
			buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "codex" })),
			buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "codex" })),
		]);

		const versionCalls = childProcessMocks.execFile.mock.calls.filter((call) => call[1]?.[0] === "--version");
		const featuresCalls = childProcessMocks.execFile.mock.calls.filter(
			(call) => call[1]?.[0] === "features" && call[1]?.[1] === "list",
		);
		expect(versionCalls).toHaveLength(1);
		expect(featuresCalls).toHaveLength(1);
	});

	it("serves stale cached Codex availability while refreshing in the background", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");

		const initial = await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "codex" }));
		expect(initial.agents.find((agent) => agent.id === "codex")?.installed).toBe(true);

		// Past the display TTL (not the much shorter launch freshness window).
		vi.setSystemTime(Date.now() + AGENT_AVAILABILITY_DISPLAY_TTL_MS + 1_000);
		// The background refresh's probe is intentionally left in flight (callback
		// never invoked); give it a real `kill` so the real, unref'd probe timeout
		// armed for it can safely no-op later instead of touching a bare `{}`.
		childProcessMocks.execFile.mockImplementation(() => ({ pid: 1, kill: () => true }) as unknown as ChildProcess);

		const stale = await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "codex" }));
		const versionCalls = childProcessMocks.execFile.mock.calls.filter((call) => call[1]?.[0] === "--version");
		const featuresCalls = childProcessMocks.execFile.mock.calls.filter(
			(call) => call[1]?.[0] === "features" && call[1]?.[1] === "list",
		);

		expect(stale.agents.find((agent) => agent.id === "codex")?.installed).toBe(true);
		expect(versionCalls).toHaveLength(2);
		// Codex's version and features probes run concurrently (see
		// `computeAgentAvailability`), so the stale-while-revalidate refresh starts
		// both even though its hung version probe's result is what's ultimately
		// used; the first (successful) pass already issued one of each.
		expect(featuresCalls).toHaveLength(2);
	});

	it("serves display reads from cache for minutes, not just seconds, under the lengthened TTL (HP-7)", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");

		await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "codex" }));
		// Well past the old 30s TTL, but inside the new display TTL: a repeated
		// display read (e.g. a runtime-stream reconnect on project switch) must
		// not re-spawn `--version` / `features list`.
		vi.setSystemTime(Date.now() + 5 * 60 * 1000);
		await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "codex" }));

		const versionCalls = childProcessMocks.execFile.mock.calls.filter((call) => call[1]?.[0] === "--version");
		const featuresCalls = childProcessMocks.execFile.mock.calls.filter(
			(call) => call[1]?.[0] === "features" && call[1]?.[1] === "list",
		);
		expect(versionCalls).toHaveLength(1);
		expect(featuresCalls).toHaveLength(1);
	});

	it("invalidates the display cache immediately when the resolved binary's PATH entry changes", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
		setBinaryIdentityResolverForTests(() => ({ path: "/usr/local/bin/codex", mtimeMs: 1 }));

		await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "codex" }));

		// A PATH edit resolves the binary to a different file entirely, well
		// inside the display TTL; this must force a fresh probe rather than
		// reuse a cache entry describing the previous file.
		setBinaryIdentityResolverForTests(() => ({ path: "/opt/homebrew/bin/codex", mtimeMs: 1 }));
		await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "codex" }));

		const versionCalls = childProcessMocks.execFile.mock.calls.filter((call) => call[1]?.[0] === "--version");
		expect(versionCalls).toHaveLength(2);
	});

	it("invalidates the display cache immediately when the resolved binary's mtime changes (reinstall/upgrade)", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
		setBinaryIdentityResolverForTests(() => ({ path: "/usr/local/bin/codex", mtimeMs: 1_000 }));

		await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "codex" }));

		// Same resolved path, but the file itself was replaced (upgrade in place):
		// the mtime differs even though PATH and the file path are unchanged.
		setBinaryIdentityResolverForTests(() => ({ path: "/usr/local/bin/codex", mtimeMs: 2_000 }));
		await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "codex" }));

		const versionCalls = childProcessMocks.execFile.mock.calls.filter((call) => call[1]?.[0] === "--version");
		expect(versionCalls).toHaveLength(2);
	});

	it("keeps task launches on the short freshness window even though display reads now use a long TTL", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");

		await expect(
			resolveAgentCommandForLaunch(createTestRuntimeConfigState({ selectedAgentId: "codex" })),
		).resolves.toMatchObject({ agentId: "codex" });

		// Past the launch freshness window but comfortably inside the much
		// longer display TTL: a launch must still re-probe instead of reusing
		// the cache the way a display read now would.
		vi.setSystemTime(Date.now() + LAUNCH_AGENT_AVAILABILITY_FRESH_MS + 1_000);
		await expect(
			resolveAgentCommandForLaunch(createTestRuntimeConfigState({ selectedAgentId: "codex" })),
		).resolves.toMatchObject({ agentId: "codex" });

		const versionCalls = childProcessMocks.execFile.mock.calls.filter((call) => call[1]?.[0] === "--version");
		expect(versionCalls).toHaveLength(2);
	});

	it("does not cache a transient timeout as agent unavailability", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
		let versionAttempt = 0;
		childProcessMocks.execFile.mockImplementation((_binary: string, args: string[], ...rest: unknown[]) => {
			const callback = readExecFileCallback(rest);
			if (args[0] === "--version") {
				versionAttempt += 1;
				if (versionAttempt === 1) {
					callback(
						Object.assign(new Error("timed out"), {
							code: null,
							killed: true,
							signal: "SIGTERM" as NodeJS.Signals,
						}),
						"",
						"",
					);
					return {} as ChildProcess;
				}
				callback(null, "0.157.0\n", "");
				return {} as ChildProcess;
			}
			callback(null, "hooks stable true\n", "");
			return {} as ChildProcess;
		});

		await expect(resolveAgentCommand(createTestRuntimeConfigState({ selectedAgentId: "codex" }))).resolves.toBeNull();
		await expect(
			resolveAgentCommand(createTestRuntimeConfigState({ selectedAgentId: "codex" })),
		).resolves.toMatchObject({
			agentId: "codex",
		});

		expect(versionAttempt).toBe(2);
	});

	it("awaits an expired availability refresh for launches instead of serving stale data", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");

		await expect(
			resolveAgentCommand(createTestRuntimeConfigState({ selectedAgentId: "codex" })),
		).resolves.toMatchObject({
			agentId: "codex",
		});
		vi.setSystemTime(Date.now() + 31_000);

		await expect(
			resolveAgentCommandForLaunch(createTestRuntimeConfigState({ selectedAgentId: "codex" })),
		).resolves.toMatchObject({ agentId: "codex" });
		const versionCalls = childProcessMocks.execFile.mock.calls.filter((call) => call[1]?.[0] === "--version");
		const featuresCalls = childProcessMocks.execFile.mock.calls.filter(
			(call) => call[1]?.[0] === "features" && call[1]?.[1] === "list",
		);
		expect(versionCalls).toHaveLength(2);
		expect(featuresCalls).toHaveLength(2);
	});

	it("refreshes a fresh cached failure before launching a newly installed agent", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockReturnValue(false);
		await expect(resolveAgentCommand(createTestRuntimeConfigState({ selectedAgentId: "codex" }))).resolves.toBeNull();

		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
		await expect(
			resolveAgentCommandForLaunch(createTestRuntimeConfigState({ selectedAgentId: "codex" })),
		).resolves.toMatchObject({ agentId: "codex" });

		expect(childProcessMocks.execFile).toHaveBeenCalledTimes(2);
	});

	it("retries one transient availability probe for startup launch resolution", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
		let versionAttempt = 0;
		childProcessMocks.execFile.mockImplementation((_binary: string, args: string[], ...rest: unknown[]) => {
			const callback = readExecFileCallback(rest);
			if (args[0] === "--version") {
				versionAttempt += 1;
				if (versionAttempt === 1) {
					callback(
						Object.assign(new Error("timed out"), {
							code: null,
							killed: true,
							signal: "SIGTERM" as NodeJS.Signals,
						}),
						"",
						"",
					);
					return {} as ChildProcess;
				}
				callback(null, "0.157.0\n", "");
				return {} as ChildProcess;
			}
			callback(null, "hooks stable true\n", "");
			return {} as ChildProcess;
		});

		await expect(
			resolveAgentCommandForLaunch(createTestRuntimeConfigState({ selectedAgentId: "codex" }), {
				retryTransient: true,
			}),
		).resolves.toMatchObject({ agentId: "codex" });
		expect(versionAttempt).toBe(2);
	});

	it("preserves a precise transient launch error and records content-safe probe diagnostics", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
		const diagnostics = vi.fn();
		setAgentAvailabilityDiagnosticSink(diagnostics);
		childProcessMocks.execFile.mockImplementation((_binary: string, _args: string[], ...rest: unknown[]) => {
			const callback = readExecFileCallback(rest);
			callback(
				Object.assign(new Error("sensitive raw launcher error"), {
					code: null,
					killed: true,
					signal: "SIGTERM" as NodeJS.Signals,
				}),
				"",
				"",
			);
			return {} as ChildProcess;
		});

		await expect(
			resolveAgentCommandForLaunch(createTestRuntimeConfigState({ selectedAgentId: "codex" })),
		).rejects.toMatchObject({
			reason: "probe_timeout",
			transient: true,
			message: expect.stringContaining("timed out"),
		});
		expect(diagnostics).toHaveBeenCalledWith({
			name: "agent.availability_probe_completed",
			payload: expect.objectContaining({
				agentId: "codex",
				probeKind: "version",
				outcome: "probe_timeout",
			}),
			level: "warn",
		});
		expect(JSON.stringify(diagnostics.mock.calls)).not.toContain("sensitive raw launcher error");
	});

	it("uses the tree-aware timeout owner instead of execFile's root-only timeout", async () => {
		vi.useFakeTimers();
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
		const kill = vi.fn(() => true);
		// Codex's version and features probes now run concurrently (see
		// `computeAgentAvailability`), so capture every probe callback, not just one.
		const probeCallbacks: ExecFileCallback[] = [];
		childProcessMocks.execFile.mockImplementation((_binary: string, args: string[], ...rest: unknown[]) => {
			if (args.includes("/pid")) return {} as ChildProcess;
			const options = rest[0] as Record<string, unknown>;
			expect(options).not.toHaveProperty("timeout");
			probeCallbacks.push(readExecFileCallback(rest));
			return { pid: 4321, kill, exitCode: null, signalCode: null } as unknown as ChildProcess;
		});

		const resolution = resolveAgentCommandForLaunch(createTestRuntimeConfigState({ selectedAgentId: "codex" }));
		// The probe timeout plus the deferred check it schedules (one fake millisecond later).
		await vi.advanceTimersByTimeAsync(3_001);
		if (process.platform === "win32") {
			expect(childProcessMocks.execFile.mock.calls.some((call) => call[1]?.includes("/pid"))).toBe(true);
		} else {
			expect(kill).toHaveBeenCalledWith("SIGTERM");
		}
		expect(probeCallbacks).toHaveLength(2);
		for (const probeCallback of probeCallbacks) {
			probeCallback(
				Object.assign(new Error("terminated after timeout"), {
					killed: true,
					signal: "SIGTERM" as NodeJS.Signals,
				}),
				"",
				"",
			);
		}

		await expect(resolution).rejects.toMatchObject({ reason: "probe_timeout", transient: true });
	});

	it("treats a timer-fired probe as a timeout even if the launcher still exits 0 with empty output", async () => {
		// Codex's npm launcher traps SIGTERM, forwards it to the real binary, and then
		// exits 0 with empty stdout/stderr instead of surfacing an execFile error. The
		// timeout timer firing is itself the evidence of a timeout; a clean-looking exit
		// afterward must not be read as "Codex ran but reported no version" (unsupported_version).
		vi.useFakeTimers();
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
		const diagnostics = vi.fn();
		setAgentAvailabilityDiagnosticSink(diagnostics);
		const kill = vi.fn(() => true);
		// Codex's version and features probes now run concurrently (see
		// `computeAgentAvailability`), so capture every probe callback, not just one.
		const probeCallbacks: ExecFileCallback[] = [];
		childProcessMocks.execFile.mockImplementation((_binary: string, args: string[], ...rest: unknown[]) => {
			if (args.includes("/pid")) return {} as ChildProcess;
			probeCallbacks.push(readExecFileCallback(rest));
			return { pid: 4321, kill, exitCode: null, signalCode: null } as unknown as ChildProcess;
		});

		const resolution = resolveAgentCommandForLaunch(createTestRuntimeConfigState({ selectedAgentId: "codex" }));
		// The probe timeout plus the deferred check it schedules (one fake millisecond later).
		await vi.advanceTimersByTimeAsync(3_001);
		if (process.platform === "win32") {
			expect(childProcessMocks.execFile.mock.calls.some((call) => call[1]?.includes("/pid"))).toBe(true);
		} else {
			expect(kill).toHaveBeenCalledWith("SIGTERM");
		}
		expect(probeCallbacks).toHaveLength(2);
		for (const probeCallback of probeCallbacks) {
			probeCallback(null, "", "");
		}

		await expect(resolution).rejects.toMatchObject({ reason: "probe_timeout", transient: true });
		expect(diagnostics).toHaveBeenCalledWith({
			name: "agent.availability_probe_completed",
			payload: expect.objectContaining({ probeKind: "version", outcome: "probe_timeout" }),
			level: "warn",
		});
	});

	it("settles a timed-out probe whose launcher never exits as a transient timeout", async () => {
		vi.useFakeTimers();
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
		const kill = vi.fn(() => true);
		childProcessMocks.execFile.mockImplementation((_binary: string, args: string[]) => {
			if (args.includes("/pid")) return {} as ChildProcess;
			// Never invokes its callback: neither termination nor force-kill reaps it.
			return { pid: 4321, kill, exitCode: null, signalCode: null } as unknown as ChildProcess;
		});

		const resolution = resolveAgentCommandForLaunch(createTestRuntimeConfigState({ selectedAgentId: "codex" }));
		const settled = expect(resolution).rejects.toMatchObject({ reason: "probe_timeout", transient: true });
		await vi.runAllTimersAsync();
		await settled;
		expect(kill).toHaveBeenCalledWith("SIGKILL");
	});

	// Real-process tests below delegate the module-mocked `execFile` to the real
	// implementation, proving `runProbeCommand`'s actual timing behavior end to end
	// (no execFile mock deciding the outcome).
	describe("runProbeCommand against real child processes", () => {
		beforeEach(() => {
			childProcessMocks.execFile.mockImplementation(childProcessMocks.realExecFile);
			// The file-level stub maps every binary to C:\tools\<binary>.exe; these
			// tests launch the real absolute Node executable, so resolve it as itself.
			commandDiscoveryMocks.resolveWindowsBinaryPath.mockImplementation((binary: string) => ({
				extension: extname(binary).toLowerCase(),
				path: binary,
			}));
			// These tests pass their own explicit timeoutMs to prove real timing
			// behavior end to end; undo the file-level test-seam override (which
			// takes priority over an explicit arg) so it doesn't shadow it.
			setAgentProbeTimeoutMsForTests(null);
		});

		it("lets a probe waiting for stdin EOF finish", async () => {
			await expect(
				runProbeCommand(
					"codex",
					"version",
					process.execPath,
					["-e", "process.stdin.on('end', () => console.log('codex-cli 0.157.1')); process.stdin.resume();"],
					5_000,
				),
			).resolves.toMatchObject({ stdout: "codex-cli 0.157.1\n" });
		});

		it("tolerates a real event-loop stall without reporting a false timeout", async () => {
			// Explicit timeout rather than the production default, so this doesn't
			// depend on that value. Generous, not short: a real `node` spawn
			// normally exits in well under a second, but Windows process creation
			// under heavy CI load can take well over 500ms, and the stall margin
			// below must stay comfortably past it so the stall — not a slow spawn —
			// is what's under test.
			const probeTimeoutMs = 5_000;
			const resultPromise = runProbeCommand(
				"claude",
				"version",
				process.execPath,
				["-e", "process.stdout.write('2.1.198'); process.exit(0);"],
				probeTimeoutMs,
			);
			// Real event-loop stall: the child exits on its own, then the main thread
			// is blocked synchronously well past the probe timeout before we ever
			// look at the result.
			const blockUntil = Date.now() + probeTimeoutMs + 1_000;
			while (Date.now() < blockUntil) {
				// busy-wait
			}
			await expect(resultPromise).resolves.toMatchObject({ stdout: "2.1.198" });
		}, 15_000);

		it("still terminates a real hung child and reports a timeout", async () => {
			// Generous timeout for the same spawn-latency reason as above: it must
			// guarantee the child is actually running (not still starting) before the
			// timer fires, on every platform, or this tests a failed spawn instead of
			// a real hang. `armChildProcessTimeout`'s `timedOut` flag is set
			// synchronously when its timer fires — before Windows tree termination
			// (taskkill) even starts — and `finish` checks `guard.isTimedOut()` first,
			// so this is `probe_timeout` on every platform regardless of how the OS
			// reports the eventual kill.
			await expect(
				runProbeCommand("claude", "version", process.execPath, ["-e", "setInterval(() => {}, 1_000);"], 5_000),
			).rejects.toMatchObject({ reason: "probe_timeout" });
		}, 15_000);
	});

	it("treats a timer-fired Codex feature probe that exits 0 with empty output as a timeout, not feature_missing", async () => {
		vi.useFakeTimers();
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
		const kill = vi.fn(() => true);
		let featuresCallback: ExecFileCallback = () => {
			throw new Error("Expected the features probe callback.");
		};
		childProcessMocks.execFile.mockImplementation((_binary: string, args: string[], ...rest: unknown[]) => {
			if (args.includes("/pid")) return {} as ChildProcess;
			const callback = readExecFileCallback(rest);
			if (args[0] === "--version") {
				callback(null, "0.157.0\n", "");
				return {} as ChildProcess;
			}
			featuresCallback = callback;
			return { pid: 4321, kill, exitCode: null, signalCode: null } as unknown as ChildProcess;
		});

		const resolution = resolveAgentCommandForLaunch(createTestRuntimeConfigState({ selectedAgentId: "codex" }));
		// The probe timeout plus the deferred check it schedules (one fake millisecond later).
		await vi.advanceTimersByTimeAsync(3_001);
		if (process.platform === "win32") {
			expect(childProcessMocks.execFile.mock.calls.some((call) => call[1]?.includes("/pid"))).toBe(true);
		} else {
			expect(kill).toHaveBeenCalledWith("SIGTERM");
		}
		// Codex's npm launcher traps SIGTERM, forwards it, and exits 0 with empty
		// output even though the timer already fired.
		featuresCallback(null, "", "");

		await expect(resolution).rejects.toMatchObject({ reason: "probe_timeout", transient: true });
	});

	it("classifies an unrelated probe signal as a failure rather than a timeout", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
		const diagnostics = vi.fn();
		setAgentAvailabilityDiagnosticSink(diagnostics);
		childProcessMocks.execFile.mockImplementation((_binary: string, _args: string[], ...rest: unknown[]) => {
			const callback = readExecFileCallback(rest);
			callback(
				Object.assign(new Error("process aborted"), {
					code: null,
					killed: false,
					signal: "SIGABRT" as NodeJS.Signals,
				}),
				"",
				"",
			);
			return {} as ChildProcess;
		});

		await expect(
			resolveAgentCommandForLaunch(createTestRuntimeConfigState({ selectedAgentId: "codex" })),
		).rejects.toMatchObject({
			reason: "probe_failed",
			transient: true,
			message: expect.stringContaining("could not run"),
		});
		expect(diagnostics).toHaveBeenCalledWith({
			name: "agent.availability_probe_completed",
			payload: expect.objectContaining({ outcome: "probe_failed" }),
			level: "warn",
		});
		const response = await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "codex" }));
		expect(runtimeConfigResponseSchema.parse(response).agents.find((agent) => agent.id === "codex")).toMatchObject({
			installed: false,
			status: "missing",
			availabilityReason: "probe_failed",
		});
	});

	it("disables Codex when native hook support cannot be confirmed", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
		childProcessMocks.execFile.mockImplementation((_binary: string, args: string[], ...rest: unknown[]) => {
			const callback = readExecFileCallback(rest);
			if (args[0] === "--version") {
				callback(null, "0.157.0\n", "");
				return {} as ChildProcess;
			}
			if (args[0] === "features" && args[1] === "list") {
				callback(null, "shell_tool                          stable             true\n", "");
				return {} as ChildProcess;
			}
			callback(null, "", "");
			return {} as ChildProcess;
		});

		const resolved = await resolveAgentCommand(createTestRuntimeConfigState({ selectedAgentId: "codex" }));
		const response = await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "codex" }));
		const codex = response.agents.find((agent) => agent.id === "codex");

		expect(resolved).toBeNull();
		expect(codex?.installed).toBe(false);
		expect(codex?.status).toBe("upgrade_required");
		expect(codex?.statusMessage).toContain("native hook support");
		expect(codex?.availabilityReason).toBe("feature_missing");
	});

	it("runs Windows command-shim availability probes through ComSpec", async () => {
		const originalPlatform = process.platform;
		const originalEnv = { ...process.env };
		const comSpec = "C:\\Windows\\System32\\cmd.exe";
		try {
			Object.defineProperty(process, "platform", { value: "win32" });
			process.env = {
				ComSpec: comSpec,
				PATH: "",
				PATHEXT: ".COM;.EXE;.BAT;.CMD",
			};
			commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "codex");
			commandDiscoveryMocks.resolveWindowsBinaryPath.mockReturnValue({
				extension: ".cmd",
				path: "C:\\tools\\codex.cmd",
			});
			childProcessMocks.execFile.mockImplementation((_binary: string, args: string[], ...rest: unknown[]) => {
				const callback = readExecFileCallback(rest);
				const commandLine = args.join(" ");
				if (commandLine.includes("--version")) {
					callback(null, "0.157.0\n", "");
					return {} as ChildProcess;
				}
				if (commandLine.includes("features") && commandLine.includes("list")) {
					callback(null, "hooks                                stable             true\n", "");
					return {} as ChildProcess;
				}
				callback(null, "", "");
				return {} as ChildProcess;
			});

			const resolved = await resolveAgentCommand(createTestRuntimeConfigState({ selectedAgentId: "codex" }));

			expect(resolved?.agentId).toBe("codex");
			expect(childProcessMocks.execFile).toHaveBeenCalledTimes(2);
			expect(childProcessMocks.execFile.mock.calls.every((call) => call[0] === comSpec)).toBe(true);
			expect(childProcessMocks.execFile.mock.calls[0]?.[1]).toEqual(expect.arrayContaining(["/d", "/s", "/c"]));
		} finally {
			Object.defineProperty(process, "platform", { value: originalPlatform });
			process.env = originalEnv;
		}
	});

	it("detects Pi from the inherited PATH", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "pi");

		const detected = detectInstalledCommands();
		const resolved = await resolveAgentCommandForLaunch(createTestRuntimeConfigState({ selectedAgentId: "pi" }));

		expect(detected).toEqual(["pi"]);
		expect(resolved).toEqual({
			agentId: "pi",
			label: "Pi",
			command: "pi",
			binary: "pi",
			args: [],
		});
		expect(commandDiscoveryMocks.isBinaryAvailableOnPath).toHaveBeenCalledWith("claude");
		expect(commandDiscoveryMocks.isBinaryAvailableOnPath).toHaveBeenCalledWith("codex");
		expect(commandDiscoveryMocks.isBinaryAvailableOnPath).toHaveBeenCalledWith("pi");
	});

	it.each(SUPPORTED_PI_VERSIONS)("admits allowlisted Pi %s for task launches", async (version) => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "pi");
		childProcessMocks.execFile.mockImplementation((_binary: string, _args: string[], ...rest: unknown[]) => {
			readExecFileCallback(rest)(null, `${version}\n`, "");
			return {} as ChildProcess;
		});
		const config = createTestRuntimeConfigState({ selectedAgentId: "pi" });

		await expect(resolveAgentCommandForLaunch(config)).resolves.toMatchObject({ agentId: "pi" });
		const response = await buildRuntimeConfigResponse(config);
		expect(response.agents.find((agent) => agent.id === "pi")).toMatchObject({
			installed: true,
			detectedVersion: version,
		});
	});

	it.each(["0.84.2", "1.5.2"])(
		"disables Pi when the detected version is older than the supported release: %s",
		async (version) => {
			commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "pi");
			childProcessMocks.execFile.mockImplementation((_binary: string, args: string[], ...rest: unknown[]) => {
				const callback = readExecFileCallback(rest);
				if (args[0] === "--version") {
					callback(null, `${version}\n`, "");
					return {} as ChildProcess;
				}
				callback(null, "", "");
				return {} as ChildProcess;
			});

			const resolved = await resolveAgentCommand(createTestRuntimeConfigState({ selectedAgentId: "pi" }));
			const response = await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "pi" }));
			const pi = response.agents.find((agent) => agent.id === "pi");

			expect(resolved).toBeNull();
			expect(pi?.installed).toBe(false);
			expect(pi?.status).toBe("upgrade_required");
			expect(pi?.statusMessage).toContain(`Supported Pi releases: ${SUPPORTED_PI_VERSIONS.join(", ")}.`);
			expect(pi?.statusMessage).toContain(`@earendil-works/pi-coding-agent@${RECOMMENDED_PI_VERSION}`);
		},
	);

	it.each(["1.6.1", "1.7.1", "1.8.1", "1.9.1", "1.10.1", "1.11.1", "1.12.1", "1.12.0-rc.1", "1.12.0+custom"])(
		"rejects untested Pi release %s",
		async (version) => {
			commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "pi");
			childProcessMocks.execFile.mockImplementation((_binary: string, args: string[], ...rest: unknown[]) => {
				const callback = readExecFileCallback(rest);
				if (args[0] === "--version") {
					callback(null, `${version}\n`, "");
					return {} as ChildProcess;
				}
				callback(null, "", "");
				return {} as ChildProcess;
			});

			const resolved = await resolveAgentCommand(createTestRuntimeConfigState({ selectedAgentId: "pi" }));
			const response = await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "pi" }));
			const pi = response.agents.find((agent) => agent.id === "pi");

			expect(resolved).toBeNull();
			expect(pi?.status).toBe("upgrade_required");
			expect(pi?.detectedVersion).toBe(version);
			const firstLine = pi?.statusMessage?.split("\n")[0];
			expect(firstLine).toContain(`Detected Pi ${version}`);
			expect(firstLine).toContain(`Use Pi ${RECOMMENDED_PI_VERSION}`);
			expect(firstLine?.length).toBeLessThanOrEqual(150);
			expect(pi?.statusMessage).toContain(`Supported Pi releases: ${SUPPORTED_PI_VERSIONS.join(", ")}.`);
		},
	);

	it("disables Pi when its version cannot be determined", async () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "pi");
		childProcessMocks.execFile.mockImplementation((_binary: string, args: string[], ...rest: unknown[]) => {
			const callback = readExecFileCallback(rest);
			if (args[0] === "--version") {
				callback(null, "pi\n", "");
				return {} as ChildProcess;
			}
			callback(null, "", "");
			return {} as ChildProcess;
		});

		const resolved = await resolveAgentCommand(createTestRuntimeConfigState({ selectedAgentId: "pi" }));
		const response = await buildRuntimeConfigResponse(createTestRuntimeConfigState({ selectedAgentId: "pi" }));
		const pi = response.agents.find((agent) => agent.id === "pi");

		expect(resolved).toBeNull();
		expect(pi?.installed).toBe(false);
		expect(pi?.status).toBe("upgrade_required");
		expect(pi?.statusMessage).toContain(`Supported Pi releases: ${SUPPORTED_PI_VERSIONS.join(", ")}.`);
	});
});

describe("buildRuntimeConfigResponse", () => {
	it.each([true, false])(
		"projects branch grouping (%s) and remains compatible with older config schemas",
		async (value) => {
			const response = await buildRuntimeConfigResponse(
				createTestRuntimeConfigState({ groupBranchesByFolder: value }),
			);
			expect(response.groupBranchesByFolder).toBe(value);
			expect(runtimeConfigResponseSchema.parse(response).groupBranchesByFolder).toBe(value);
			const { groupBranchesByFolder: _grouping, ...responseWithoutGrouping } = response;
			expect(runtimeConfigResponseSchema.safeParse(responseWithoutGrouping).success).toBe(false);
			expect(runtimeConfigSaveRequestSchema.parse({ groupBranchesByFolder: value })).toEqual({
				groupBranchesByFolder: value,
			});
			expect(runtimeConfigSaveRequestSchema.parse({}).groupBranchesByFolder).toBeUndefined();
			expect(runtimeConfigSaveRequestSchema.safeParse({ groupBranchesByFolder: "true" }).success).toBe(false);
			// An older runtime strips the additive setting rather than rejecting the whole save.
			const legacyRequestSchema = runtimeConfigSaveRequestSchema.omit({ groupBranchesByFolder: true });
			expect(legacyRequestSchema.parse({ groupBranchesByFolder: value, terminalFontWeight: 400 })).toEqual({
				terminalFontWeight: 400,
			});
			const legacyResponseSchema = runtimeConfigResponseSchema.omit({ groupBranchesByFolder: true });
			expect(legacyResponseSchema.safeParse(response).success).toBe(true);
		},
	);

	it("the shared root config factory derives the disabled branch folder default", () => {
		expect(createTestRuntimeConfigState().groupBranchesByFolder).toBe(false);
	});

	it.each([true, false])("projects the project worktree default (%s) as an optional API field", async (value) => {
		const response = await buildRuntimeConfigResponse(createTestRuntimeConfigState({ defaultUseWorktree: value }));
		expect(response.defaultUseWorktree).toBe(value);
		expect(runtimeConfigResponseSchema.parse(response).defaultUseWorktree).toBe(value);
		expect(runtimeConfigSaveRequestSchema.parse({ defaultUseWorktree: value })).toEqual({
			defaultUseWorktree: value,
		});
		const { defaultUseWorktree: _defaultUseWorktree, ...legacyResponse } = response;
		expect(runtimeConfigResponseSchema.parse(legacyResponse).defaultUseWorktree).toBeUndefined();
		expect(runtimeConfigSaveRequestSchema.parse({}).defaultUseWorktree).toBeUndefined();
		expect(runtimeConfigSaveRequestSchema.safeParse({ defaultUseWorktree: "false" }).success).toBe(false);
	});

	it("reports launch-config-derived native UI availability", async () => {
		const response = await buildRuntimeConfigResponse(createTestRuntimeConfigState(), {
			nativeUiAvailable: false,
			hostIntegrationMode: "unavailable",
		});

		expect(response.runtimeCapabilities).toEqual({
			nativeUiAvailable: false,
			hostIntegrationMode: "unavailable",
		});
	});

	it("reports the runtime host platform for browser open-target commands", async () => {
		const response = await buildRuntimeConfigResponse(createTestRuntimeConfigState());
		const expectedPlatform =
			process.platform === "darwin"
				? "mac"
				: process.platform === "win32"
					? "windows"
					: process.platform === "linux"
						? "linux"
						: "other";

		expect(response.runtimePlatform).toBe(expectedPlatform);
	});

	it("includes curated agent definitions with empty default args", async () => {
		const config = createTestRuntimeConfigState();

		const response = await buildRuntimeConfigResponse(config);

		expect(response.agents.map((agent) => agent.id)).toEqual(["claude", "codex", "pi"]);
		expect(response.agents.find((agent) => agent.id === "claude")?.defaultArgs).toEqual([]);
		expect(response.agents.find((agent) => agent.id === "codex")?.defaultArgs).toEqual([]);
		expect(response.agents.find((agent) => agent.id === "pi")?.defaultArgs).toEqual([]);
	});

	it("omits autonomous flags from curated agent commands when disabled", async () => {
		const config = createTestRuntimeConfigState();
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "claude");

		const response = await buildRuntimeConfigResponse(config);

		expect(response.agents.map((agent) => agent.id)).toEqual(["claude", "codex", "pi"]);
		expect(response.agents.find((agent) => agent.id === "claude")?.defaultArgs).toEqual([]);
		expect(response.agents.find((agent) => agent.id === "codex")?.defaultArgs).toEqual([]);
		expect(response.agents.find((agent) => agent.id === "claude")?.command).toBe("claude");
		expect(response.agents.find((agent) => agent.id === "codex")?.command).toBe("codex");
		expect(response.agents.find((agent) => agent.id === "pi")?.command).toBe("pi");
	});

	it("sets debug mode from runtime environment variables", async () => {
		process.env.QUARTERDECK_DEBUG_MODE = "true";
		const response = await buildRuntimeConfigResponse(createTestRuntimeConfigState());
		expect(response.debugModeEnabled).toBe(true);
	});

	it("supports debug_mode fallback env name", async () => {
		process.env.debug_mode = "1";
		const response = await buildRuntimeConfigResponse(createTestRuntimeConfigState());
		expect(response.debugModeEnabled).toBe(true);
	});

	it("publishes launch-scoped native UI availability", async () => {
		const response = await buildRuntimeConfigResponse(createTestRuntimeConfigState(), {
			nativeUiAvailable: false,
			hostIntegrationMode: "unavailable",
		});
		expect(response.runtimeCapabilities.nativeUiAvailable).toBe(false);
	});
});

describe("parseCodexFeaturesListOutput", () => {
	it("accepts column output where the feature row is not `removed`", () => {
		expect(parseCodexFeaturesListOutput("hooks                                stable             true\n")).toBe(true);
	});

	it("rejects output where the feature row is marked removed (aligned columns)", () => {
		expect(parseCodexFeaturesListOutput("hooks                                removed            false\n")).toBe(
			false,
		);
	});

	it("tolerates tab-separated columns", () => {
		expect(parseCodexFeaturesListOutput("hooks\tstable\ttrue\n")).toBe(true);
		expect(parseCodexFeaturesListOutput("hooks\tremoved\tfalse\n")).toBe(false);
	});

	it("tolerates single-space-separated columns", () => {
		expect(parseCodexFeaturesListOutput("hooks stable true\n")).toBe(true);
		expect(parseCodexFeaturesListOutput("hooks removed false\n")).toBe(false);
	});

	it("rejects output where the feature row is present but disabled", () => {
		expect(parseCodexFeaturesListOutput("hooks stable false\n")).toBe(false);
	});

	it("treats missing feature rows as unsupported", () => {
		expect(parseCodexFeaturesListOutput("shell_tool stable true\n")).toBe(false);
		expect(parseCodexFeaturesListOutput("")).toBe(false);
	});

	it("does not false-match on other feature names that contain `hooks`", () => {
		expect(parseCodexFeaturesListOutput("plugin_hooks stable true\n")).toBe(false);
		expect(parseCodexFeaturesListOutput("codex_hooks stable true\n")).toBe(false);
	});
});
