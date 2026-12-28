import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
	RuntimeOwnedProcessShutdownOutcome,
	RuntimeShutdownOutcome,
} from "../../../src/core/api/runtime-shutdown";
import type { RuntimeBootstrapOptions } from "../../../src/server/runtime-bootstrap";
import { startAdmittedRuntime } from "../../../src/server/runtime-launch";
import type { AcquireRuntimeOwnershipOptions } from "../../../src/server/runtime-ownership";
import {
	RuntimeStartupCleanupError,
	type RuntimeStartupCleanupReport,
} from "../../../src/server/runtime-startup-cleanup";
import { createRuntimeShutdown } from "../../../src/server/shutdown-coordinator";
import * as writeAdmission from "../../../src/state/runtime-write-admission";

const installWrites = writeAdmission.installRuntimeWriteAdmission;
const waitForWrites = writeAdmission.waitForRuntimeWriteQuiescence;
let disposeWrites: (() => void) | undefined;

const mocks = vi.hoisted(() => {
	const clean: RuntimeShutdownOutcome = { status: "clean", safeToExit: true, safeToReleaseOwnership: true };
	const state: {
		current: boolean;
		onLost: (() => void) | undefined;
		bootstrap: RuntimeBootstrapOptions | null;
		beforeSpawn: (() => void) | null;
	} = { current: true, onLost: undefined, bootstrap: null, beforeSpawn: null };
	const lease = {
		getClaim: () => ({ process: { pid: process.pid, creationIdentity: "test:current" } }),
		canonicalStateHome: "/synthetic/quarterdeck",
		generation: "355c5709-6b94-48fa-936a-b8e9df87d1bc",
		bootIdentity: "synthetic-boot",
		isCurrent: vi.fn(() => state.current),
		assertCurrent: vi.fn(() => {
			if (!state.current) throw new Error("lost");
		}),
		markProcessCustodyDirty: vi.fn(),
		markReady: vi.fn(async () => undefined),
		markStopping: vi.fn(async () => undefined),
		release: vi.fn(async () => undefined),
	};
	const stopProcesses = vi.fn(async (): Promise<RuntimeOwnedProcessShutdownOutcome> => ({ status: "stopped" }));
	return {
		clean,
		state,
		lease,
		stopProcesses,
		prepare: vi.fn(async (): Promise<void> => undefined),
		stopPersistence: vi.fn(async (_allowed: boolean): Promise<void> => undefined),
		close: vi.fn(async (): Promise<void> => undefined),
		clearAccess: vi.fn(),
		construct: vi.fn(),
		fail: vi.fn(async () => undefined),
		recordEvent: vi.fn(),
		abortDeferredDeletes: vi.fn(),
		waitForDeletes: vi.fn(async (): Promise<void> => undefined),
		assertNoPendingBackupRestore: vi.fn(async (): Promise<void> => undefined),
		assertRecoveryAdmission: vi.fn(async (): Promise<void> => undefined),
		cleanupPiPrompts: vi.fn(async (_stateHome: string): Promise<void> => undefined),
		waitForWrites: vi.fn(async (_stateHome: string): Promise<void> => undefined),
	};
});

vi.mock("../../../src/core/index.js", () => ({
	createRuntimeCapabilities: () => ({ nativeUiAvailable: false }),
	getQuarterdeckRuntimeHost: () => "127.0.0.1",
	getQuarterdeckRuntimePort: () => 3500,
}));
vi.mock("../../../src/core/runtime-process-launch-admission.js", () => ({
	installRuntimeProcessLaunchAdmission: ({ beforeSpawn }: { beforeSpawn: () => void }) => {
		mocks.state.beforeSpawn = beforeSpawn;
	},
}));
vi.mock("../../../src/state/project-state.js", () => ({
	getRuntimeHomePath: () => "/synthetic/quarterdeck",
	isUnderWorktreesHome: () => false,
}));
vi.mock("../../../src/workdir/task-worktree-deferred-delete.js", () => ({
	deferredTaskWorkspaceDeletes: { abort: mocks.abortDeferredDeletes, whenIdle: mocks.waitForDeletes },
}));
vi.mock("../../../src/server/runtime-ownership.js", () => ({
	acquireRuntimeOwnership: async (options: AcquireRuntimeOwnershipOptions) => {
		mocks.state.onLost = options.onOwnershipLost;
		return { kind: "acquired", lease: mocks.lease };
	},
}));
vi.mock("../../../src/server/runtime-client-access.js", () => ({
	RuntimeClientAccess: class {
		clear = mocks.clearAccess;
	},
}));
vi.mock("../../../src/server/runtime-bootstrap.js", () => ({
	startRuntime: async (options: RuntimeBootstrapOptions) => {
		mocks.state.bootstrap = options;
		mocks.construct();
		const shutdown = createRuntimeShutdown(
			{
				projectRegistry: { listManagedProjects: () => [] },
				warn: vi.fn(),
				prepareForShutdown: mocks.prepare,
				beforeProcessSnapshot: options.beforeProcessSnapshot,
				stopOwnedProcesses: mocks.stopProcesses,
				stopPersistenceForShutdown: () => mocks.stopPersistence(options.persistenceAllowed?.() ?? true),
				persistenceAllowed: options.persistenceAllowed,
				closeRuntimeServer: mocks.close,
			},
			options.shutdownAdmission,
		);
		return {
			url: "http://127.0.0.1:3500/",
			shutdown: (request?: { skipSessionCleanup?: boolean }) => shutdown(request?.skipSessionCleanup),
			diagnostics: {
				markFailed: mocks.fail,
				close: vi.fn(async () => undefined),
				recordEvent: mocks.recordEvent,
				runtimeInstanceId: "8d2e6fad-de2a-4ffb-8123-c3ad8a5716d4",
			},
		};
	},
}));
vi.mock("../../../src/state/state-backup.js", () => ({
	assertNoPendingBackupRestore: mocks.assertNoPendingBackupRestore,
}));
vi.mock("../../../src/server/runtime-recovery-admission.js", () => ({
	assertRuntimeRecoveryAdmission: mocks.assertRecoveryAdmission,
}));
vi.mock("../../../src/terminal/pi-prompt-storage.js", () => ({
	cleanupAbandonedPiPromptFiles: mocks.cleanupPiPrompts,
}));
vi.mock("../../../src/state", () => ({ listProjectIndexEntries: async () => [] }));
vi.mock("../../../src/server/runtime-startup-paths.js", () => ({ hasGitRepository: vi.fn() }));
vi.mock("../../../src/server/runtime-owner-client.js", () => ({}));
vi.mock("../../../src/server/desktop-runtime-host-effects.js", () => ({}));

async function launch() {
	return await startAdmittedRuntime({
		quarterdeckVersion: "0.0.0-test",
		nativeUiAvailable: false,
		hostSimulationConfigPath: null,
		skipShutdownCleanup: false,
		desktopStartup: null,
	});
}

describe("admitted runtime shutdown composition", () => {
	const exitCode = process.exitCode;
	beforeEach(() => {
		vi.clearAllMocks();
		vi.spyOn(writeAdmission, "installRuntimeWriteAdmission").mockImplementation((options) => {
			disposeWrites = installWrites(options);
			return disposeWrites;
		});
		mocks.waitForWrites.mockImplementation(waitForWrites);
		vi.spyOn(writeAdmission, "waitForRuntimeWriteQuiescence").mockImplementation(mocks.waitForWrites);
		mocks.state.current = true;
		mocks.state.onLost = undefined;
		mocks.state.bootstrap = null;
		mocks.state.beforeSpawn = null;
		mocks.lease.markStopping.mockResolvedValue(undefined);
		mocks.assertNoPendingBackupRestore.mockReset().mockResolvedValue(undefined);
		mocks.assertRecoveryAdmission.mockReset().mockResolvedValue(undefined);
		mocks.cleanupPiPrompts.mockReset().mockResolvedValue(undefined);
		vi.stubEnv("QUARTERDECK_STATE_HOME", "/synthetic/quarterdeck");
	});
	afterEach(async () => {
		vi.useRealTimers();
		await waitForWrites("/synthetic/quarterdeck");
		disposeWrites?.();
		disposeWrites = undefined;
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		process.exitCode = exitCode;
	});
	it("fences partial construction without treating it as a clean rollback", async () => {
		const failure = new Error("could not construct server");
		mocks.construct.mockImplementationOnce(() => {
			mocks.state.beforeSpawn?.();
			throw failure;
		});
		await expect(launch()).rejects.toBe(failure);
		expect(mocks.waitForDeletes).toHaveBeenCalledBefore(mocks.waitForWrites);
		expect(mocks.waitForWrites).toHaveBeenCalledOnce();
		expect(() => mocks.state.beforeSpawn?.()).toThrow("Runtime process launches have stopped.");
		expect(mocks.lease.markReady).not.toHaveBeenCalled();
		expect(mocks.lease.release).not.toHaveBeenCalled();
	});

	it("keeps partial startup persistence admitted until its one late cleanup completes, without release", async () => {
		let resolve!: (report: RuntimeStartupCleanupReport) => void;
		const promise = new Promise<RuntimeStartupCleanupReport>((done) => {
			resolve = done;
		});
		mocks.construct.mockImplementationOnce(() => {
			throw new RuntimeStartupCleanupError(
				{ status: "incomplete", reasons: ["deadline"], safeToExit: false, safeToReleaseOwnership: false },
				new Error("startup failed"),
				promise,
			);
		});
		const error: unknown = await launch().catch((error: unknown) => error);
		if (!(error instanceof RuntimeStartupCleanupError)) throw new Error("Expected startup deadline");
		expect(mocks.state.bootstrap?.persistenceAllowed?.()).toBe(true);
		expect(mocks.waitForWrites).not.toHaveBeenCalled();
		resolve({ reasons: [], failures: [] });
		await error.completion;
		expect(mocks.state.bootstrap?.persistenceAllowed?.()).toBe(false);
		expect(mocks.waitForWrites).toHaveBeenCalledOnce();
		expect(mocks.lease.release).not.toHaveBeenCalled();
	});

	it("rolls back failed ready publication through full completion and drains writes before release", async () => {
		const failure = new Error("ready publication failed");
		mocks.lease.markReady.mockImplementationOnce(async () => {
			mocks.state.beforeSpawn?.();
			throw failure;
		});
		vi.useFakeTimers();
		let complete!: () => void;
		mocks.stopProcesses.mockImplementationOnce(async () => {
			await new Promise<void>((resolve) => {
				complete = resolve;
			});
			return { status: "stopped" };
		});
		let drain!: () => void;
		const deletes = new Promise<void>((resolve) => {
			drain = resolve;
		});
		mocks.waitForDeletes.mockReturnValueOnce(deletes);
		const starting = launch().catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(7_001);
		const failureReport = await starting;
		if (!(failureReport instanceof RuntimeStartupCleanupError)) throw new Error("Expected a bounded rollback report");
		expect(failureReport.cause).toBe(failure);
		expect(failureReport.shutdownOutcome).toMatchObject({ reasons: ["deadline"] });
		expect(mocks.stopProcesses).toHaveBeenCalledOnce();
		expect(mocks.lease.markProcessCustodyDirty).toHaveBeenCalledOnce();
		expect(mocks.lease.release).not.toHaveBeenCalled();
		complete();
		await vi.waitFor(() => expect(mocks.waitForDeletes).toHaveBeenCalledOnce());
		expect(mocks.lease.release).not.toHaveBeenCalled();
		expect(() => mocks.state.beforeSpawn?.()).toThrow("Runtime process launches have stopped.");
		await expect(
			writeAdmission.withRuntimeWriteOperation(["/synthetic/quarterdeck/board.json"], async () => {}),
		).rejects.toBeInstanceOf(writeAdmission.RuntimeWriteAdmissionError);
		drain();
		await expect(failureReport.completion).resolves.toEqual({ reasons: [], failures: [] });
		expect(mocks.stopProcesses).toHaveBeenCalledOnce();
		expect(mocks.clearAccess).toHaveBeenCalledOnce();
		expect(mocks.fail).toHaveBeenCalledWith(failure, "startup");
		expect(mocks.fail).toHaveBeenCalledBefore(mocks.stopProcesses);
		expect(mocks.waitForWrites).toHaveBeenCalledBefore(mocks.lease.release);
		expect(mocks.lease.release).toHaveBeenCalledOnce();
	});

	it.each(["processes_unconfirmed", "persistence_failed", "server_close_failed"] as const)(
		"retains custody and the startup error when rollback reports %s",
		async (reason) => {
			const failure = new Error("ready publication failed");
			mocks.lease.markReady.mockRejectedValueOnce(failure);
			const outcome: RuntimeShutdownOutcome = {
				status: "incomplete",
				safeToExit: false,
				safeToReleaseOwnership: false,
				reasons: [reason],
			};
			if (reason === "processes_unconfirmed") mocks.stopProcesses.mockResolvedValueOnce({ status: "unconfirmed" });
			else if (reason === "persistence_failed")
				mocks.stopPersistence.mockRejectedValueOnce(new Error("write failed"));
			else mocks.close.mockRejectedValueOnce(new Error("close failed"));
			await expect(launch()).rejects.toMatchObject({
				name: "RuntimeStartupCleanupError",
				cause: failure,
				shutdownOutcome: outcome,
			});
			expect(mocks.waitForWrites).toHaveBeenCalledOnce();
			expect(mocks.lease.release).not.toHaveBeenCalled();
		},
	);

	it("refuses release if ownership is lost during the rollback write drain", async () => {
		mocks.lease.markReady.mockRejectedValueOnce(new Error("ready publication failed"));
		mocks.waitForWrites.mockImplementationOnce(async () => {
			mocks.state.current = false;
		});
		await expect(launch()).rejects.toMatchObject({ shutdownOutcome: { reasons: ["ownership_lost"] } });
		expect(mocks.stopProcesses).toHaveBeenCalledOnce();
		expect(mocks.lease.release).not.toHaveBeenCalled();
	});

	it("returns internal runtime identity without a standalone-browser launch capability", async () => {
		const result = await launch();
		expect(result).not.toHaveProperty("createBrowserUrl");
		expect(mocks.state.bootstrap?.clientAccess).toBeDefined();
		await result.shutdown(true);
	});

	it("blocks prior recovery and prompt cleanup when a backup restore has not finished", async () => {
		mocks.assertNoPendingBackupRestore.mockRejectedValueOnce(new Error("pending backup restore"));
		await launch();
		await expect(mocks.state.bootstrap?.beforeRecovery?.()).rejects.toThrow("pending backup restore");
		expect(mocks.assertRecoveryAdmission).not.toHaveBeenCalled();
		expect(mocks.cleanupPiPrompts).not.toHaveBeenCalled();
	});

	it("awaits recovery admission and rechecks the lease before removing abandoned Pi prompts", async () => {
		let allowRecovery!: () => void;
		mocks.assertRecoveryAdmission.mockImplementationOnce(
			async () => await new Promise<void>((resolve) => (allowRecovery = resolve)),
		);
		await launch();
		expect(mocks.cleanupPiPrompts).not.toHaveBeenCalled();
		const recovery = mocks.state.bootstrap?.beforeRecovery?.();
		await Promise.resolve();
		expect(mocks.assertNoPendingBackupRestore).toHaveBeenCalledBefore(mocks.assertRecoveryAdmission);
		expect(mocks.assertRecoveryAdmission).toHaveBeenCalledExactlyOnceWith({
			stateHome: mocks.lease.canonicalStateHome,
			currentGeneration: mocks.lease.generation,
			bootIdentity: mocks.lease.bootIdentity,
		});
		expect(mocks.cleanupPiPrompts).not.toHaveBeenCalled();
		allowRecovery();
		await recovery;
		expect(mocks.cleanupPiPrompts).toHaveBeenCalledExactlyOnceWith(mocks.lease.canonicalStateHome);
		expect(mocks.lease.assertCurrent.mock.invocationCallOrder.at(-1)).toBeLessThan(
			mocks.cleanupPiPrompts.mock.invocationCallOrder[0] ?? 0,
		);
	});

	it("preserves abandoned Pi prompts when prior process recovery is denied", async () => {
		mocks.assertRecoveryAdmission.mockRejectedValueOnce(new Error("prior process still alive"));
		await launch();
		await expect(mocks.state.bootstrap?.beforeRecovery?.()).rejects.toThrow("prior process still alive");
		expect(mocks.cleanupPiPrompts).not.toHaveBeenCalled();
	});

	it("preserves abandoned Pi prompts if ownership is lost while recovery admission is pending", async () => {
		mocks.assertRecoveryAdmission.mockImplementationOnce(async () => {
			mocks.state.current = false;
		});
		await launch();
		await expect(mocks.state.bootstrap?.beforeRecovery?.()).rejects.toThrow("lost");
		expect(mocks.cleanupPiPrompts).not.toHaveBeenCalled();
	});

	it("fails recovery closed when abandoned private Pi prompt cleanup fails", async () => {
		mocks.cleanupPiPrompts.mockRejectedValueOnce(new Error("private prompt cleanup failed"));
		await launch();
		await expect(mocks.state.bootstrap?.beforeRecovery?.()).rejects.toThrow("private prompt cleanup failed");
	});

	it("shares deadline cleanup until settlement, then retries an incomplete result", async () => {
		const incomplete: RuntimeShutdownOutcome = {
			status: "incomplete",
			safeToExit: false,
			safeToReleaseOwnership: false,
			reasons: ["processes_unconfirmed"],
		};
		vi.useFakeTimers();
		let complete!: () => void;
		mocks.stopProcesses.mockImplementationOnce(async () => {
			await new Promise<void>((resolve) => {
				complete = resolve;
			});
			return { status: "unconfirmed" };
		});
		const runtime = await launch();
		const first = runtime.runtime?.shutdown();
		const bounded = runtime.shutdown();
		await vi.advanceTimersByTimeAsync(7_001);
		expect(await bounded).toMatchObject({ reasons: ["deadline"] });
		expect(await runtime.shutdown()).toMatchObject({ reasons: ["deadline"] });
		expect(runtime.runtime?.shutdown()).toBe(first);
		expect(mocks.stopProcesses).toHaveBeenCalledOnce();
		expect(mocks.lease.release).not.toHaveBeenCalled();
		let settled = false;
		const waiting = runtime.shutdown(true).then((outcome) => {
			settled = true;
			return outcome;
		});
		await Promise.resolve();
		expect(settled).toBe(false);
		complete();
		expect(await waiting).toEqual(incomplete);
		expect(await (await first)?.completion).toEqual(incomplete);
		expect(await runtime.shutdown(true)).toEqual(mocks.clean);
		expect(await runtime.shutdown(true)).toEqual(mocks.clean);
		expect(mocks.stopProcesses).toHaveBeenCalledTimes(2);
		expect(mocks.prepare).toHaveBeenCalledOnce();
		expect(mocks.stopPersistence).toHaveBeenCalledOnce();
		expect(mocks.waitForWrites).toHaveBeenCalledOnce();
		expect(mocks.lease.markStopping).toHaveBeenCalledOnce();
		expect(mocks.lease.release).toHaveBeenCalledOnce();
	});

	it("fences and drains admitted writes on incomplete completion without releasing ownership", async () => {
		const incomplete: RuntimeShutdownOutcome = {
			status: "incomplete",
			safeToExit: false,
			safeToReleaseOwnership: false,
			reasons: ["quiescence_failed", "processes_unconfirmed"],
		};
		mocks.prepare.mockRejectedValueOnce(new Error("quiescence failed"));
		mocks.stopProcesses.mockResolvedValueOnce({ status: "unconfirmed" });
		const runtime = await launch();
		let releaseWriter!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseWriter = resolve;
		});
		const writing = writeAdmission.withRuntimeWriteOperation(
			["/synthetic/quarterdeck/sessions.json"],
			async () => await gate,
		);
		let settled = false;
		const stopping = runtime.shutdown(true).then((outcome) => {
			settled = true;
			return outcome;
		});
		try {
			await vi.waitFor(() => expect(mocks.waitForWrites).toHaveBeenCalledOnce());
			expect(settled).toBe(false);
			expect(mocks.lease.release).not.toHaveBeenCalled();
			await expect(
				writeAdmission.withRuntimeWriteOperation(["/synthetic/quarterdeck/board.json"], async () => {}),
			).rejects.toBeInstanceOf(writeAdmission.RuntimeWriteAdmissionError);
			releaseWriter();
			await writing;
			expect(await stopping).toEqual(incomplete);
			expect(mocks.lease.release).not.toHaveBeenCalled();
		} finally {
			releaseWriter();
			await writing;
		}
	});

	it("shares a late release across bounded Quit and completion callers, then forgets the deadline", async () => {
		vi.useFakeTimers();
		let publish!: () => void;
		mocks.lease.release.mockImplementationOnce(async () => {
			// Real release closes ordinary access before publication completes.
			mocks.state.current = false;
			await new Promise<void>((resolve) => {
				publish = resolve;
			});
			return undefined;
		});
		const runtime = await launch();
		const bounded = runtime.shutdown();
		const joined = runtime.shutdown(true);
		await vi.advanceTimersByTimeAsync(7_001);
		expect(await bounded).toMatchObject({ reasons: ["deadline"] });
		expect(await runtime.shutdown()).toMatchObject({ reasons: ["deadline"] });
		expect(mocks.lease.release).toHaveBeenCalledOnce();
		expect(mocks.waitForWrites).toHaveBeenCalledBefore(mocks.lease.release);
		expect(mocks.state.bootstrap?.persistenceAllowed?.()).toBe(false);
		expect(() => mocks.state.beforeSpawn?.()).toThrow("Runtime process launches have stopped.");
		publish();
		expect(await joined).toEqual(mocks.clean);
		expect(await runtime.shutdown()).toEqual(mocks.clean);
		expect((await runtime.runtime?.shutdown())?.outcome).toEqual(mocks.clean);
		expect(mocks.lease.release).toHaveBeenCalledOnce();
		expect(mocks.stopProcesses).toHaveBeenCalledOnce();
	});

	it("reports settled persistence on release failure and retries only publication", async () => {
		mocks.lease.release.mockImplementationOnce(async () => {
			mocks.state.current = false;
			throw new Error("transient publication failure");
		});
		const runtime = await launch();
		await expect(runtime.shutdown(true)).resolves.toMatchObject({
			status: "incomplete",
			reasons: ["persistence_failed"],
			safeToExit: false,
		});
		expect(mocks.state.bootstrap?.persistenceAllowed?.()).toBe(false);
		expect(mocks.waitForWrites).toHaveBeenCalledBefore(mocks.lease.release);
		mocks.lease.isCurrent.mockClear();
		await expect(Promise.all([runtime.shutdown(true), runtime.shutdown()])).resolves.toEqual([
			mocks.clean,
			mocks.clean,
		]);
		expect(mocks.lease.release).toHaveBeenCalledTimes(2);
		expect(mocks.lease.isCurrent).not.toHaveBeenCalled();
		expect(mocks.stopProcesses).toHaveBeenCalledOnce();
		expect(mocks.waitForWrites).toHaveBeenCalledOnce();
		expect(mocks.lease.markStopping).toHaveBeenCalledOnce();
	});

	it("does not mistake a session persistence failure for a retryable publication failure", async () => {
		mocks.stopPersistence.mockRejectedValueOnce(new Error("session write failed"));
		mocks.stopProcesses.mockResolvedValueOnce({ status: "unconfirmed" });
		const runtime = await launch();
		expect(await runtime.shutdown(true)).toMatchObject({ reasons: ["processes_unconfirmed", "persistence_failed"] });
		expect(await runtime.shutdown(true)).toMatchObject({ reasons: ["persistence_failed"] });
		expect(await runtime.shutdown(true)).toMatchObject({ reasons: ["persistence_failed"] });
		expect(mocks.stopProcesses).toHaveBeenCalledTimes(2);
		expect(mocks.stopPersistence).toHaveBeenCalledOnce();
		expect(mocks.waitForWrites).toHaveBeenCalledOnce();
		expect(mocks.lease.release).not.toHaveBeenCalled();
	});

	it("retries a failed close without restarting process cleanup or opening admission", async () => {
		mocks.close.mockRejectedValueOnce(new Error("close failed"));
		const runtime = await launch();
		expect(await runtime.shutdown(true)).toMatchObject({ reasons: ["server_close_failed"] });
		expect(mocks.state.bootstrap?.persistenceAllowed?.()).toBe(false);
		expect(mocks.lease.release).not.toHaveBeenCalled();
		expect(await runtime.shutdown(true)).toEqual(mocks.clean);
		expect(mocks.stopProcesses).toHaveBeenCalledOnce();
		expect(mocks.close).toHaveBeenCalledTimes(2);
		expect(mocks.waitForWrites).toHaveBeenCalledOnce();
		expect(mocks.lease.release).toHaveBeenCalledOnce();
	});

	it("does not acknowledge a rejected drain and retries only the unfinished drain and release", async () => {
		mocks.waitForWrites.mockRejectedValueOnce(new Error("synthetic failure"));
		const runtime = await launch();
		await expect(runtime.shutdown(true)).rejects.toThrow("synthetic failure");
		expect(mocks.lease.release).not.toHaveBeenCalled();
		await expect(runtime.shutdown(true)).resolves.toEqual(mocks.clean);
		expect(mocks.waitForWrites).toHaveBeenCalledTimes(2);
		expect(mocks.stopProcesses).toHaveBeenCalledOnce();
		expect(mocks.close).toHaveBeenCalledOnce();
	});

	it("rejects a new write queued after observing quiescence and before releasing custody", async () => {
		const write = vi.fn(async () => undefined);
		mocks.waitForWrites.mockImplementation(async (stateHome) => {
			await waitForWrites(stateHome);
			// Exercise the actual write guard in the async gap after its zero-count read.
			await expect(
				writeAdmission.withRuntimeWriteOperation([`${stateHome}/board.json`], write),
			).rejects.toBeInstanceOf(writeAdmission.RuntimeWriteAdmissionError);
		});
		const runtime = await launch();
		await expect(runtime.shutdown(true)).resolves.toEqual(mocks.clean);
		expect(write).not.toHaveBeenCalled();
		expect(mocks.abortDeferredDeletes.mock.invocationCallOrder[0]).toBeLessThan(
			mocks.waitForWrites.mock.invocationCallOrder[0] ?? 0,
		);
		expect(mocks.lease.release).toHaveBeenCalledOnce();
		await expect(
			writeAdmission.withRuntimeWriteOperation(["/synthetic/quarterdeck/board.json"], write),
		).rejects.toBeInstanceOf(writeAdmission.RuntimeWriteAdmissionError);
	});
	it("publishes the exact diagnostic identity separately from runtime custody", async () => {
		const runtime = await launch();
		expect(runtime.ready.diagnosticInstanceId).toBe("8d2e6fad-de2a-4ffb-8123-c3ad8a5716d4");
		expect(runtime.ready.runtimeGeneration).toBe(mocks.lease.generation);
		expect(runtime.ready.diagnosticInstanceId).not.toBe(runtime.ready.runtimeGeneration);
		await runtime.shutdown(true);
	});

	it("still revokes access and completes cleanup when stopping descriptor publication fails", async () => {
		mocks.lease.markStopping.mockRejectedValue(new Error("synthetic disk failure"));
		const runtime = await launch();
		await expect(runtime.shutdown(true)).resolves.toEqual(mocks.clean);
		await expect(runtime.shutdown(true)).resolves.toEqual(mocks.clean);
		expect(mocks.clearAccess).toHaveBeenCalledOnce();
		expect(mocks.clearAccess.mock.invocationCallOrder[0]).toBeLessThan(
			mocks.lease.markStopping.mock.invocationCallOrder[0] ?? 0,
		);
		expect(mocks.stopProcesses).toHaveBeenCalledOnce();
		expect(mocks.lease.release).toHaveBeenCalledOnce();
		expect(mocks.recordEvent).toHaveBeenCalledWith(
			"runtime.ownership_stopping_publication_failed",
			{},
			{},
			{ level: "warn", essential: true },
		);
	});

	it("shares one cleanup when descriptor publication synchronously discovers lease loss", async () => {
		mocks.lease.markStopping.mockImplementation(async () => {
			mocks.state.current = false;
			mocks.state.onLost?.();
			throw new Error("synthetic lost lease");
		});
		const runtime = await launch();
		await expect(runtime.shutdown(true)).resolves.toMatchObject({
			status: "incomplete",
			safeToReleaseOwnership: false,
			reasons: ["ownership_lost"],
		});
		expect(mocks.stopProcesses).toHaveBeenCalledOnce();
		expect(mocks.stopPersistence).toHaveBeenCalledExactlyOnceWith(false);
		expect(mocks.clearAccess).toHaveBeenCalledOnce();
		expect(mocks.lease.release).not.toHaveBeenCalled();
		await Promise.resolve();
	});

	it("permanently blocks late child launches at the snapshot boundary while retaining the write lease", async () => {
		await launch();
		expect(() => mocks.state.beforeSpawn?.()).not.toThrow();
		expect(mocks.lease.markProcessCustodyDirty).toHaveBeenCalledOnce();
		mocks.state.bootstrap?.beforeProcessSnapshot?.();
		expect(() => mocks.state.beforeSpawn?.()).toThrow("Runtime process launches have stopped.");
		expect(mocks.lease.markProcessCustodyDirty).toHaveBeenCalledOnce();
		expect(mocks.state.bootstrap?.persistenceAllowed?.()).toBe(true);
	});
});
