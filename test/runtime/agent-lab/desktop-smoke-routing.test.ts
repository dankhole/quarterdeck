import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readPairedBuildIdentity } from "../../../desktop/scripts/build-identity.mjs";
import { readDesktopEnvironmentPreferences } from "../../../desktop/src/environment-preferences";
import type * as agentDiscoveryRecoveryModule from "../../../scripts/agent-lab/desktop-agent-discovery-recovery";
import {
	exerciseDesktopAgentDiscoveryRecovery,
	prepareDesktopAgentDiscoveryRecovery,
} from "../../../scripts/agent-lab/desktop-agent-discovery-recovery";
import type * as compareWindowModule from "../../../scripts/agent-lab/desktop-compare-window";
import { exerciseDesktopCompareWindow } from "../../../scripts/agent-lab/desktop-compare-window";
import { type DesktopLabFixture, prepareDesktopLabFixture } from "../../../scripts/agent-lab/desktop-fixture";
import { exerciseDesktopMainLoss } from "../../../scripts/agent-lab/desktop-main-loss-scenario";
import type * as markdownModule from "../../../scripts/agent-lab/desktop-markdown";
import { exerciseDesktopMarkdown } from "../../../scripts/agent-lab/desktop-markdown";
import { exercisePackagedDesktopPerformance } from "../../../scripts/agent-lab/desktop-performance-run";
import {
	exerciseDesktopRendererRecovery,
	openDesktopPrimaryProject,
} from "../../../scripts/agent-lab/desktop-renderer-recovery";
import type * as secondLaunchModule from "../../../scripts/agent-lab/desktop-second-launch";
import { proveDesktopSecondLaunch } from "../../../scripts/agent-lab/desktop-second-launch";
import type * as recoveryModule from "../../../scripts/agent-lab/desktop-session-recovery";
import {
	type DesktopSessionRecoverySeed,
	exerciseDesktopSessionRecovery,
	prepareDesktopSessionRecovery,
} from "../../../scripts/agent-lab/desktop-session-recovery";
import { runDesktopSmoke } from "../../../scripts/agent-lab/desktop-smoke";
import { measureStartupNavigation, observeStartupBoard } from "../../../scripts/agent-lab/desktop-startup-probe";
import { finishWindowsDesktopLifecycle } from "../../../scripts/agent-lab/desktop-windows-fixture";
import { exerciseWindowsTaskRelaunch } from "../../../scripts/agent-lab/desktop-windows-task-relaunch";
import { writeAgentProviderLaunchers } from "../../../scripts/agent-lab/fixture";
import { UiPreferencesStore } from "../../../src/config/ui-preferences-store";

const mocks = vi.hoisted(() => {
	const taskStatus = { waitFor: vi.fn(async () => {}) };
	class Locator {
		waitFor = vi.fn(async () => {});
		click = vi.fn(async () => {});
		fill = vi.fn(async () => {});
		focus = vi.fn(async () => {});
		isVisible = vi.fn(async () => false);
		getAttribute = vi.fn(async () => "task-one");
		evaluateAll = vi.fn(async () => ["task-one"]);
		locator = vi.fn((_selector: string) => taskStatus);
		first() {
			return this;
		}
		filter() {
			return this;
		}
		getByRole = vi.fn((_role: string, _options: { name: string | RegExp; exact?: boolean }) => this);
		and = vi.fn((status: typeof taskStatus) => status);
		getByPlaceholder() {
			return this;
		}
	}
	const locator = new Locator();
	const page = {
		url: () => "app://quarterdeck/project-one",
		evaluate: vi.fn(async () => ({ nodeRequire: false, nodeProcess: false })),
		locator: vi.fn(() => locator),
		getByRole: vi.fn(() => locator),
		getByTestId: vi.fn(() => locator),
		keyboard: { type: vi.fn(async () => {}), press: vi.fn(async (_key: string) => {}) },
	};
	const driver = {
		prepareFixture: vi.fn(async (operation: () => Promise<unknown>) => operation()),
		launch: vi.fn(async () => page),
		elapsedSinceLaunchMs: vi.fn(() => 560),
		markReady: vi.fn(async () => {}),
		inspect: vi.fn(async () => {}),
		stop: vi.fn(async () => {}),
		resizeOwnedWindow: vi.fn(async () => {}),
		sockets: { assertTraffic: vi.fn() },
		app: {
			evaluate: vi.fn(async () => {
				throw new Error("Performance lane requested a native lifecycle action.");
			}),
		},
	};
	return { page, driver, locator, taskStatus };
});

vi.mock("../../../desktop/scripts/build-identity.mjs", () => ({
	readPairedBuildIdentity: vi.fn(async () => "synthetic-build"),
}));
vi.mock("../../../scripts/agent-lab/desktop-driver", () => ({
	DesktopLabDriver: vi.fn(function Driver(fixture: DesktopLabFixture) {
		return { ...mocks.driver, fixture };
	}),
	withDesktopDeadline: <T>(promise: Promise<T>) => promise,
}));
vi.mock("../../../scripts/agent-lab/desktop-fixture", () => ({ prepareDesktopLabFixture: vi.fn() }));
vi.mock("../../../scripts/agent-lab/desktop-agent-discovery-recovery", () => ({
	prepareDesktopAgentDiscoveryRecovery: vi.fn(),
	exerciseDesktopAgentDiscoveryRecovery: vi.fn(async () => {}),
}));
vi.mock("../../../scripts/agent-lab/desktop-startup-probe", () => ({
	observeStartupBoard: vi.fn(async () => ({
		initialBoard: "activity",
		domContentLoadedMs: 110,
		width: 1440,
		height: 900,
	})),
	measureStartupNavigation: vi.fn(async () => ({ gitMs: 80, filesMs: 76 })),
}));
vi.mock("../../../scripts/agent-lab/desktop-windows-custody", () => ({ proveWindowsChromiumCustody: vi.fn() }));
vi.mock("../../../scripts/agent-lab/desktop-windows-fixture", () => ({
	assertWindowsDesktopInUse: vi.fn(),
	finishWindowsDesktopLifecycle: vi.fn(),
}));
vi.mock("../../../scripts/agent-lab/desktop-windows-survivor", () => ({ prepareWindowsGenerationSurvivor: vi.fn() }));
vi.mock("../../../scripts/agent-lab/desktop-windows-task-relaunch", () => ({ exerciseWindowsTaskRelaunch: vi.fn() }));
vi.mock("../../../scripts/agent-lab/desktop-compare-window", async (importOriginal) => ({
	...(await importOriginal<typeof compareWindowModule>()),
	exerciseDesktopCompareWindow: vi.fn(async () => {}),
}));
vi.mock("../../../scripts/agent-lab/desktop-renderer-recovery", () => ({
	openDesktopPrimaryProject: vi.fn(async () => {}),
	exerciseDesktopRendererRecovery: vi.fn(),
}));
vi.mock("../../../scripts/agent-lab/desktop-main-loss-scenario", () => ({ exerciseDesktopMainLoss: vi.fn() }));
vi.mock("../../../scripts/agent-lab/desktop-markdown", async (importOriginal) => ({
	...(await importOriginal<typeof markdownModule>()),
	exerciseDesktopMarkdown: vi.fn(async () => {}),
}));
vi.mock("../../../scripts/agent-lab/desktop-performance-run", () => ({
	exercisePackagedDesktopPerformance: vi.fn(async () => {}),
}));
vi.mock("../../../scripts/agent-lab/desktop-session-recovery", async (importOriginal) => ({
	...(await importOriginal<typeof recoveryModule>()),
	prepareDesktopSessionRecovery: vi.fn(),
	exerciseDesktopSessionRecovery: vi.fn(),
}));
vi.mock("../../../scripts/agent-lab/desktop-second-launch", async (importOriginal) => ({
	...(await importOriginal<typeof secondLaunchModule>()),
	proveDesktopSecondLaunch: vi.fn(),
}));
vi.mock("../../../scripts/agent-lab/desktop-session-evidence", () => ({
	readDesktopTaskSession: vi.fn(async () => ({})),
}));
vi.mock("../../../scripts/agent-lab/desktop-fake-readiness", () => ({
	projectDesktopFakeReadiness: vi.fn(() => ({ pid: 50003 })),
	assertDesktopFakeProcessOwnership: vi.fn(() => ({ startedAt: "synthetic-agent-birth" })),
	projectDesktopFakeReadinessDiagnostic: vi.fn(),
}));
vi.mock("../../../scripts/agent-lab/desktop-processes", () => ({
	listDesktopProcesses: vi.fn(async () => []),
	collectOwnedDesktopProcesses: vi.fn(),
	sameDesktopProcess: vi.fn(),
}));
vi.mock("../../../scripts/agent-lab/desktop-fake-history", () => ({ readDesktopFakeHistory: vi.fn(async () => ({})) }));

let fixture: DesktopLabFixture;
async function createFixture(): Promise<DesktopLabFixture> {
	const root = await mkdtemp(join(tmpdir(), "quarterdeck-performance-routing-"));
	const project = join(root, "project");
	const artifacts = join(root, "artifacts");
	await mkdir(project);
	await mkdir(artifacts);
	await writeFile(join(project, "desktop-smoke-proof.txt"), "packaged-pty-verified");
	return {
		config: {
			version: 1,
			tempRoot: root,
			stateHome: join(root, "state"),
			userDataPath: join(root, "user-data"),
			projectPath: project,
			hostSimulationConfigPath: join(root, "host.json"),
			processEvidencePath: join(root, "processes.json"),
		},
		configPath: join(root, "config.json"),
		manifestPath: join(artifacts, "desktop-manifest.json"),
		environment: {},
		forbiddenHostLaunchLogPath: join(artifacts, "forbidden-host-launches.log"),
		keepTemp: false,
		manifest: {
			schemaVersion: 1,
			surface: "electron",
			runId: "routing-test",
			status: "ready",
			appPath: "/synthetic/Quarterdeck.app",
			executablePath: "/synthetic/Quarterdeck.app/Contents/MacOS/Quarterdeck",
			artifactDir: artifacts,
			tempRoot: root,
			userDataPath: join(root, "user-data"),
			stateHome: join(root, "state"),
			projectPath: project,
			showWindow: false,
			agent: { mode: "fake" },
			providerVersion: null,
			mainPid: 50001,
			helperPid: 50002,
			rendererPids: [],
			processes: [
				{ pid: 50002, parentPid: 50001, startedAt: "synthetic-helper-birth", command: "synthetic-helper" },
			],
			remainingPids: [],
			createdAt: "synthetic",
			stoppedAt: null,
			failure: null,
		},
	};
}

describe("isolated Windows startup measurements", () => {
	const request = {
		appPath: "unused",
		includeAgent: false,
		keepTemp: true,
		startup: {
			first: "files",
			variant: "baseline",
			build: {
				schemaVersion: 1,
				version: "1.0.0",
				sourceSha: "a".repeat(40),
				sourceDirty: false,
				buildId: "synthetic-build",
				arch: "x64",
				appAsarSha256: "a".repeat(64),
			},
		},
	} as const;
	async function prepareStartupFixture() {
		fixture = await createFixture();
		await mkdir(fixture.config.stateHome);
		fixture.manifest.physicalAppPath = join(fixture.config.tempRoot, "payload");
		const launchRequest = {
			schemaVersion: 1 as const,
			appPath: fixture.manifest.appPath,
			arch: request.startup.build.arch,
			version: request.startup.build.version,
			buildId: request.startup.build.buildId,
			appAsarSha256: request.startup.build.appAsarSha256,
			stateHome: fixture.config.stateHome,
			projectPath: fixture.config.projectPath,
		};
		fixture.launchRequest = launchRequest;
		Object.assign(fixture, {
			windowsInstallation: { initial: { owner: { kind: "npm", identity: request.startup.build } } },
		});
		vi.mocked(prepareDesktopLabFixture).mockResolvedValue(fixture);
		return launchRequest;
	}
	beforeEach(() => vi.clearAllMocks());
	it.each([
		{ agentMode: "real-codex" as const },
		{ showWindow: true },
		{ includeAgent: true },
		{ windowsTaskRelaunch: true },
		{ performance: true },
		{ taskWorkspace: true },
		{ appearance: true },
		{ compareWindow: true },
		{ sessionRecovery: true },
	])("refuses incompatible options before installing: %j", async (options) => {
		await expect(runDesktopSmoke({ ...request, ...options })).rejects.toThrow("Startup measurement requires");
		expect(prepareDesktopLabFixture).not.toHaveBeenCalled();
	});
	it.skipIf(process.platform !== "win32")(
		"times the initial Board before inspection without a project click or reload",
		async () => {
			await prepareStartupFixture();
			mocks.driver.elapsedSinceLaunchMs.mockReturnValueOnce(350);
			try {
				const result = await runDesktopSmoke(request);
				expect(result.startup).toEqual({
					first: "files",
					variant: "baseline",
					buildId: "synthetic-build",
					runId: "routing-test",
					observationStartMs: 350,
					initialBoard: "activity",
					launchToBoardMs: 560,
					domContentLoadedMs: 110,
					width: 1440,
					height: 900,
					gitMs: 80,
					filesMs: 76,
				});
				expect(readPairedBuildIdentity).toHaveBeenCalledBefore(mocks.driver.launch);
				expect(mocks.driver.launch).toHaveBeenCalledWith({ onboardingSeeded: true });
				expect(
					JSON.parse(await readFile(join(fixture.config.stateHome, "ui-preferences.json"), "utf8")).values,
				).toEqual({
					"quarterdeck.onboarding.dialog.shown": true,
					"quarterdeck.onboarding.tips.dismissed": true,
				});
				expect(mocks.driver.elapsedSinceLaunchMs).toHaveBeenCalledTimes(2);
				expect(vi.mocked(observeStartupBoard).mock.invocationCallOrder[0]).toBeLessThan(
					mocks.driver.elapsedSinceLaunchMs.mock.invocationCallOrder[1],
				);
				expect(mocks.driver.elapsedSinceLaunchMs).toHaveBeenCalledBefore(mocks.driver.inspect);
				expect(measureStartupNavigation).toHaveBeenCalledWith(mocks.page, "files");
				expect(openDesktopPrimaryProject).not.toHaveBeenCalled();
				expect(mocks.driver.app.evaluate).not.toHaveBeenCalled();
				expect(mocks.driver.stop).toHaveBeenCalledBefore(vi.mocked(finishWindowsDesktopLifecycle));
			} finally {
				await rm(fixture.config.tempRoot, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform !== "win32")(
		"seeds the dirty diff before launch and requires its marker in Git",
		async () => {
			await prepareStartupFixture();
			try {
				const path = join(fixture.config.projectPath, "example.ts");
				await writeFile(path, "export const original = true;\n");
				let sourceAtLaunch = "";
				mocks.driver.launch.mockImplementationOnce(async () => {
					sourceAtLaunch = await readFile(path, "utf8");
					return mocks.page;
				});
				const result = await runDesktopSmoke({ ...request, startup: { ...request.startup, dirty: true } });
				const marker = vi.mocked(measureStartupNavigation).mock.calls[0][2];
				expect(marker).toEqual(expect.stringMatching(/\S/));
				expect(sourceAtLaunch).toContain(`"${marker}"`);
				expect(result.startup).not.toHaveProperty("dirty");
				expect(result.startup).not.toHaveProperty("fixture");
			} finally {
				await rm(fixture.config.tempRoot, { recursive: true, force: true });
			}
		},
	);
	it
		.skipIf(process.platform !== "win32")
		.each([
			{ buildId: "different-build" },
			{ arch: "arm64" },
			{ appAsarSha256: "b".repeat(64) },
			{ pairedBuildId: "stale-renderer" },
		])("never launches a mismatched build: %j", async (mismatch) => {
		const launch = await prepareStartupFixture();
		if (mismatch.pairedBuildId) vi.mocked(readPairedBuildIdentity).mockResolvedValueOnce(mismatch.pairedBuildId);
		else Object.assign(launch, mismatch);
		try {
			await expect(runDesktopSmoke(request)).rejects.toThrow("differs from the requested build");
			expect(mocks.driver.launch).not.toHaveBeenCalled();
			expect(mocks.driver.stop).toHaveBeenCalledOnce();
		} finally {
			await rm(fixture.config.tempRoot, { recursive: true, force: true });
		}
	});
});

describe("hidden Windows task relaunch routing", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it.each([
		{ showWindow: true },
		{ includeAgent: false },
		{ agentMode: "real-codex" as const },
		{ agentMode: "real-claude" as const },
		{ mainLoss: true },
		{ taskWorkspace: true },
		{ appearance: true },
		{ windowsTerminalFocus: true },
		{ sessionRecovery: true },
		{ reviewTask: true },
	])("rejects incompatible options before fixture or account access: %j", async (options) => {
		await expect(runDesktopSmoke({ appPath: "unused", windowsTaskRelaunch: true, ...options })).rejects.toThrow(
			"--windows-task-relaunch requires",
		);
		expect(prepareDesktopLabFixture).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform === "win32")("rejects a non-Windows host", async () => {
		await expect(runDesktopSmoke({ appPath: "unused", windowsTaskRelaunch: true })).rejects.toThrow(
			"--windows-task-relaunch requires",
		);
		expect(prepareDesktopLabFixture).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform !== "win32")("uses only the relaunch path and stops the last SDK owner", async () => {
		fixture = await createFixture();
		vi.mocked(prepareDesktopLabFixture).mockResolvedValue(fixture);
		const last = { ...fixture, manifest: { ...fixture.manifest, mainPid: 50004 } };
		const finalStop = vi.fn();
		vi.mocked(exerciseWindowsTaskRelaunch).mockImplementationOnce(async (_page, driver, options) => {
			const replacement = Object.assign(Object.create(driver), { fixture: last, stop: finalStop });
			options.setCleanupOwner(replacement);
		});
		try {
			await runDesktopSmoke({ appPath: "unused", windowsTaskRelaunch: true, keepTemp: true });
			expect(exerciseWindowsTaskRelaunch).toHaveBeenCalledOnce();
			expect(mocks.driver.prepareFixture).not.toHaveBeenCalled();
			expect(mocks.driver.app.evaluate).not.toHaveBeenCalled();
			expect(exerciseDesktopRendererRecovery).not.toHaveBeenCalled();
			expect(exerciseDesktopMainLoss).not.toHaveBeenCalled();
			expect(exerciseDesktopSessionRecovery).not.toHaveBeenCalled();
			expect(finalStop).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
			expect(finishWindowsDesktopLifecycle).toHaveBeenCalledExactlyOnceWith(last, expect.any(Function));
		} finally {
			await rm(fixture.config.tempRoot, { recursive: true, force: true });
		}
	});
});

describe.skipIf(process.platform !== "win32")("Windows real-provider admission", () => {
	it.each([
		["real-codex", "Codex"],
		["real-claude", "Claude"],
	] as const)("rejects %s before creating a fixture", async (agentMode, provider) => {
		vi.mocked(prepareDesktopLabFixture).mockClear();
		await expect(runDesktopSmoke({ appPath: "unused", agentMode })).rejects.toThrow(
			`Windows Agent Lab does not support real ${provider}`,
		);
		expect(prepareDesktopLabFixture).not.toHaveBeenCalled();
	});
});

it.skipIf(process.platform === "darwin")("refuses the macOS Markdown scenario before preparing a fixture", async () => {
	vi.mocked(prepareDesktopLabFixture).mockClear();
	await expect(runDesktopSmoke({ appPath: "unused", markdownDocument: true, includeAgent: false })).rejects.toThrow(
		"Markdown document checks require macOS",
	);
	expect(prepareDesktopLabFixture).not.toHaveBeenCalled();
});

describe("agent discovery recovery admission", () => {
	const options = { appPath: "unused", agentDiscoveryRecovery: true, includeAgent: false };

	beforeEach(() => vi.clearAllMocks());

	it.each([
		{ includeAgent: undefined },
		{ includeAgent: true },
		{ showWindow: true },
		{ agentMode: "real-codex" as const },
		{ agentMode: "real-claude" as const },
		{ sessionRecovery: true },
		{ appearance: true },
		{ taskWorkspace: true },
		{ windowsTaskRelaunch: true },
	])("rejects incompatible options before accessing the package: %j", async (conflict) => {
		await expect(runDesktopSmoke({ ...options, ...conflict })).rejects.toThrow(
			"--agent-discovery-recovery requires hidden macOS, --no-agent, fake mode, and no other scenario.",
		);
		expect(prepareDesktopLabFixture).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform === "darwin")("rejects unsupported platforms before accessing the package", async () => {
		await expect(runDesktopSmoke(options)).rejects.toThrow("--agent-discovery-recovery requires hidden macOS");
		expect(prepareDesktopLabFixture).not.toHaveBeenCalled();
	});
});

describe.skipIf(process.platform !== "darwin")("packaged scenario routing", () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		mocks.locator.evaluateAll.mockResolvedValueOnce([]);
		fixture = await createFixture();
		vi.mocked(prepareDesktopLabFixture).mockResolvedValue(fixture);
	});
	afterEach(async () => {
		await rm(fixture.config.tempRoot, { recursive: true, force: true });
	});

	it("routes performance without crash/reload, second launch or main loss", async () => {
		await runDesktopSmoke({ appPath: fixture.manifest.appPath, performance: true });
		expect(mocks.page.getByTestId).toHaveBeenCalledWith("open-settings-button");
		expect(mocks.page.locator).toHaveBeenCalledWith('[data-task-id="task-one"]:visible');
		expect(mocks.locator.locator).toHaveBeenCalledExactlyOnceWith('[data-task-status="review"]');
		expect(mocks.locator.getByRole).toHaveBeenCalledWith("img", { name: "Ready for review", exact: true });
		expect(mocks.locator.and).toHaveBeenCalledExactlyOnceWith(mocks.taskStatus);
		expect(mocks.taskStatus.waitFor).toHaveBeenCalledExactlyOnceWith({ state: "attached" });
		expect(mocks.taskStatus.waitFor).toHaveBeenCalledBefore(vi.mocked(exercisePackagedDesktopPerformance));
		expect(exercisePackagedDesktopPerformance).toHaveBeenCalledExactlyOnceWith(
			mocks.page,
			expect.objectContaining({ fixture }),
			"task-one",
		);
		expect(exerciseDesktopRendererRecovery).not.toHaveBeenCalled();
		expect(proveDesktopSecondLaunch).not.toHaveBeenCalled();
		expect(exerciseDesktopMainLoss).not.toHaveBeenCalled();
		expect(mocks.driver.app.evaluate).not.toHaveBeenCalled();
		expect(mocks.driver.stop).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
	});
	it.each([
		{ notifications: true },
		{ compareWindow: true },
		{ mainLoss: true },
		{ nativeExperience: true },
		{ manualShells: true },
		{ npmLaunch: true },
		{ sessionRecovery: true },
		{ showWindow: true },
		{ includeAgent: false },
		{ agentMode: "real-codex" as const },
		{ agentMode: "real-claude" as const },
	])("rejects conflicting performance selection before fixture preparation: %j", async (conflict) => {
		await expect(
			runDesktopSmoke({ appPath: fixture.manifest.appPath, performance: true, ...conflict }),
		).rejects.toThrow();
		expect(prepareDesktopLabFixture).not.toHaveBeenCalled();
		expect(mocks.driver.launch).not.toHaveBeenCalled();
	});
	it.each([
		{},
		{ includeAgent: true },
		{ includeAgent: false, showWindow: true },
		{ includeAgent: false, agentMode: "real-codex" as const },
		{ includeAgent: false, agentMode: "real-claude" as const },
		{ includeAgent: false, npmLaunch: true },
		{ includeAgent: false, manualShells: true },
		{ includeAgent: false, nativeExperience: true },
		{ includeAgent: false, performance: true },
		{ includeAgent: false, mainLoss: true },
	])("rejects conflicting acknowledgement options before fixture or app access: %j", async (options) => {
		await expect(
			runDesktopSmoke({ appPath: fixture.manifest.appPath, sessionRecovery: true, ...options }),
		).rejects.toThrow("no other scenario");
		expect(prepareDesktopLabFixture).not.toHaveBeenCalled();
		expect(mocks.driver.launch).not.toHaveBeenCalled();
	});

	it("seeds unclean ownership before launch and runs only acknowledgement before normal cleanup", async () => {
		const seed = { claim: { generation: "synthetic-seed" } } as DesktopSessionRecoverySeed;
		vi.mocked(prepareDesktopSessionRecovery).mockResolvedValueOnce(seed);
		await runDesktopSmoke({ appPath: fixture.manifest.appPath, sessionRecovery: true, includeAgent: false });
		expect(prepareDesktopSessionRecovery).toHaveBeenCalledExactlyOnceWith(fixture);
		expect(vi.mocked(prepareDesktopSessionRecovery).mock.invocationCallOrder[0]).toBeLessThan(
			mocks.driver.launch.mock.invocationCallOrder[0] ?? 0,
		);
		expect(exerciseDesktopSessionRecovery).toHaveBeenCalledExactlyOnceWith(
			mocks.page,
			expect.objectContaining({ fixture }),
			seed,
		);
		expect(mocks.driver.markReady).toHaveBeenCalledOnce();
		expect(mocks.driver.inspect.mock.calls.at(-1)).toEqual(["completed"]);
		expect(mocks.driver.stop).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
		expect(openDesktopPrimaryProject).not.toHaveBeenCalled();
		expect(mocks.page.getByRole).not.toHaveBeenCalled();
		expect(mocks.page.keyboard.press).not.toHaveBeenCalled();
		expect(proveDesktopSecondLaunch).not.toHaveBeenCalled();
		expect(exerciseDesktopRendererRecovery).not.toHaveBeenCalled();
		expect(exerciseDesktopMainLoss).not.toHaveBeenCalled();
	});

	it("routes the hidden no-agent Compare lane directly to the narrow scenario and normal cleanup", async () => {
		await runDesktopSmoke({ appPath: fixture.manifest.appPath, compareWindow: true, includeAgent: false });
		expect(exerciseDesktopCompareWindow).toHaveBeenCalledExactlyOnceWith(
			mocks.page,
			expect.objectContaining({ fixture }),
		);
		expect(mocks.driver.markReady).toHaveBeenCalledOnce();
		expect(mocks.driver.inspect.mock.calls).toEqual([["ready"], ["completed"]]);
		expect(mocks.driver.stop).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
		expect(proveDesktopSecondLaunch).not.toHaveBeenCalled();
		expect(exerciseDesktopRendererRecovery).not.toHaveBeenCalled();
		expect(exerciseDesktopMainLoss).not.toHaveBeenCalled();
		expect(mocks.driver.app.evaluate).not.toHaveBeenCalled();
		expect(mocks.page.keyboard.press).not.toHaveBeenCalled();
	});

	it.each([
		{ includeAgent: undefined },
		{ includeAgent: true },
		{ showWindow: true },
		{ agentMode: "real-codex" as const },
		{ agentMode: "real-claude" as const },
		{ npmLaunch: true },
		{ manualShells: true },
		{ nativeExperience: true },
		{ performance: true },
		{ mainLoss: true },
		{ sessionRecovery: true },
		{ notifications: true },
	])("rejects conflicting Compare options before creating a fixture: %j", async (options) => {
		await expect(
			runDesktopSmoke({ appPath: fixture.manifest.appPath, compareWindow: true, includeAgent: false, ...options }),
		).rejects.toThrow("Compare window checks require");
		expect(prepareDesktopLabFixture).not.toHaveBeenCalled();
		expect(mocks.driver.launch).not.toHaveBeenCalled();
	});

	it("stages only fixture launchers and restores their original probe replies", async () => {
		const { prepareDesktopAgentDiscoveryRecovery: prepare } = await vi.importActual<
			typeof agentDiscoveryRecoveryModule
		>("../../../scripts/agent-lab/desktop-agent-discovery-recovery");
		const bin = join(fixture.config.tempRoot, "bin");
		await mkdir(bin);
		await writeAgentProviderLaunchers(bin, { mode: "fake" });
		const pi = join(bin, "pi");
		const codex = join(bin, "codex");
		const readLaunchers = () => Promise.all([readFile(pi, "utf8"), readFile(codex, "utf8")]);
		const original = await readLaunchers();
		const seed = await prepare(fixture);
		expect(await readLaunchers()).toEqual(["#!/bin/sh\nexit 1\n", "#!/bin/sh\nexit 1\n"]);
		const prefs = await new UiPreferencesStore(join(fixture.config.stateHome, "ui-preferences.json")).read();
		expect(prefs.values).toEqual({
			"quarterdeck.onboarding.dialog.shown": true,
			"quarterdeck.onboarding.tips.dismissed": true,
			"quarterdeck.task-create-last-agent-id": "pi",
		});
		expect(await readDesktopEnvironmentPreferences(fixture.config.userDataPath)).toEqual({
			version: 1,
			importLoginShellEnvironment: false,
			extraExecutableDirectories: [],
		});
		await seed.restoreLaunchers();
		expect(await readLaunchers()).toEqual(original);
	});

	it("seeds discovery failure before launch and leaves onboarding untouched", async () => {
		const seed = { restoreLaunchers: vi.fn(async () => {}) };
		vi.mocked(prepareDesktopAgentDiscoveryRecovery).mockResolvedValueOnce(seed);
		await runDesktopSmoke({ appPath: fixture.manifest.appPath, agentDiscoveryRecovery: true, includeAgent: false });
		expect(prepareDesktopAgentDiscoveryRecovery).toHaveBeenCalledExactlyOnceWith(fixture);
		expect(prepareDesktopAgentDiscoveryRecovery).toHaveBeenCalledBefore(mocks.driver.launch);
		expect(mocks.driver.launch).toHaveBeenCalledExactlyOnceWith({ onboardingSeeded: true });
		expect(exerciseDesktopAgentDiscoveryRecovery).toHaveBeenCalledExactlyOnceWith(
			mocks.page,
			expect.objectContaining({ fixture }),
			seed,
		);
		expect(mocks.page.getByRole).not.toHaveBeenCalled();
		expect(openDesktopPrimaryProject).not.toHaveBeenCalled();
		expect(mocks.driver.app.evaluate).not.toHaveBeenCalled();
		expect(mocks.driver.inspect.mock.calls).toEqual([["ready"], ["completed"]]);
		expect(mocks.driver.stop).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
	});

	it("runs only the standalone Markdown scenario before normal cleanup", async () => {
		await runDesktopSmoke({ appPath: fixture.manifest.appPath, markdownDocument: true, includeAgent: false });
		expect(exerciseDesktopMarkdown).toHaveBeenCalledExactlyOnceWith(mocks.page, expect.objectContaining({ fixture }));
		expect(mocks.driver.inspect.mock.calls).toEqual([["ready"], ["completed"]]);
		expect(mocks.driver.stop).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
		expect(proveDesktopSecondLaunch).not.toHaveBeenCalled();
		expect(exerciseDesktopRendererRecovery).not.toHaveBeenCalled();
	});

	it.each([{ includeAgent: undefined }, { showWindow: true }, { compareWindow: true }, { reviewTask: true }])(
		"refuses conflicting Markdown selection before creating a fixture: %j",
		async (options) => {
			await expect(
				runDesktopSmoke({ appPath: "unused", markdownDocument: true, includeAgent: false, ...options }),
			).rejects.toThrow(
				"Markdown document checks require macOS, --no-agent, a hidden window, and no other scenario.",
			);
			expect(prepareDesktopLabFixture).not.toHaveBeenCalled();
			expect(mocks.driver.launch).not.toHaveBeenCalled();
		},
	);

	it("retains normal cleanup ownership when the Compare scenario fails", async () => {
		const failure = new Error("Compare isolation proof failed");
		vi.mocked(exerciseDesktopCompareWindow).mockRejectedValueOnce(failure);
		await expect(
			runDesktopSmoke({ appPath: fixture.manifest.appPath, compareWindow: true, includeAgent: false }),
		).rejects.toThrow(failure.message);
		expect(mocks.driver.stop).toHaveBeenCalledExactlyOnceWith(failure, undefined);
		expect(exerciseDesktopRendererRecovery).not.toHaveBeenCalled();
	});

	it("preserves fixture preparation failure for cleanup and never launches an app", async () => {
		const failure = new Error("fixture child could not establish dead custody");
		vi.mocked(prepareDesktopSessionRecovery).mockRejectedValueOnce(failure);
		await expect(
			runDesktopSmoke({ appPath: fixture.manifest.appPath, sessionRecovery: true, includeAgent: false }),
		).rejects.toThrow(failure.message);
		expect(mocks.driver.launch).not.toHaveBeenCalled();
		expect(mocks.driver.markReady).not.toHaveBeenCalled();
		expect(mocks.driver.stop).toHaveBeenCalledExactlyOnceWith(failure, undefined);
	});
});
