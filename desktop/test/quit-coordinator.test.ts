import { describe, expect, it, vi } from "vitest";
import type { DesktopQuitPreflightResponse } from "../../src/shared/desktop-bridge-contract.js";
import { navigateDesktopDocument, prepareDesktopRuntimeStart } from "../src/desktop-navigation.js";
import { DesktopQuitCoordinator, type DesktopQuitOptions } from "../src/quit-coordinator.js";

const READY: DesktopQuitPreflightResponse = {
	requestId: "request",
	runtimeGeneration: "generation",
	decision: "ready",
	status: { dirtyEditorCount: 0, activeSessionCount: 0, needsInputSessionCount: 0, runtimeConnected: true },
};
const DIRTY: DesktopQuitPreflightResponse = {
	...READY,
	decision: "blocked",
	status: { ...READY.status, dirtyEditorCount: 1 },
};

function fixture(overrides: Partial<DesktopQuitOptions> = {}) {
	const options: DesktopQuitOptions = {
		needsFrontendPreflight: () => true,
		cleanupState: () => "running",
		preflight: vi.fn(async () => READY),
		isSealValid: () => true,
		releasePreflight: vi.fn(),
		getSummary: vi.fn(
			async () =>
				({ method: "get-quit-summary", owned: true, liveProcessCount: 3, pendingLaunches: false }) as const,
		),
		stop: vi.fn(async () => ({ status: "clean", safeToExit: true, safeToReleaseOwnership: true }) as const),
		confirmSessions: vi.fn(async () => true),
		confirmUnconfirmedExit: vi.fn(async () => true),
		inform: vi.fn(async () => undefined),
		onStopping: vi.fn(),
		...overrides,
	};
	return { owner: new DesktopQuitCoordinator(options), options };
}

describe("native quit and runtime restart lease", () => {
	it("handles Windows session end through sealed, clean Quit without prompting about sessions", async () => {
		const { owner, options } = fixture();
		expect(await owner.request("system_shutdown")).toEqual({ kind: "clean" });
		expect(options.preflight).toHaveBeenNthCalledWith(1, "system_shutdown");
		expect(options.preflight).toHaveBeenNthCalledWith(2, "system_shutdown", true);
		expect(options.stop).toHaveBeenCalledOnce();
		expect(options.confirmSessions).not.toHaveBeenCalled();
		expect(options.confirmUnconfirmedExit).not.toHaveBeenCalled();
	});
	it("does not turn an in-flight Restart confirmation into a Windows shutdown approval", async () => {
		let approve!: (value: boolean) => void;
		const confirm = new Promise<boolean>((resolve) => {
			approve = resolve;
		});
		const { owner, options } = fixture({ confirmSessions: vi.fn(() => confirm) });
		const restart = owner.request("restart");
		await vi.waitFor(() => expect(options.confirmSessions).toHaveBeenCalledOnce());
		expect(await owner.request("system_shutdown")).toEqual({ kind: "cancelled" });
		expect(owner.isNormalQuitPending()).toBe(false);
		expect(options.stop).not.toHaveBeenCalled();
		expect(options.releasePreflight).not.toHaveBeenCalled();
		approve(true);
		expect(await restart).toEqual({ kind: "clean" });
		expect(options.stop).toHaveBeenCalledOnce();
	});
	it.each([
		[DIRTY, READY],
		[READY, DIRTY],
		[READY, null],
	] as const)("keeps the runtime alive if Windows shutdown cannot seal drafts", async (initial, sealed) => {
		const { owner, options } = fixture({ preflight: vi.fn(async (_, seal) => (seal ? sealed : initial)) });
		expect(await owner.request("system_shutdown")).toEqual({ kind: "cancelled" });
		expect(options.stop).not.toHaveBeenCalled();
		expect(options.inform).not.toHaveBeenCalled();
		expect(options.releasePreflight).toHaveBeenCalledOnce();
	});
	it.each(["already_unconfirmed", "incomplete", "failed"] as const)(
		"never opens a Force Quit or cleanup modal on Windows session end (%s)",
		async (mode) => {
			const { owner, options } = fixture({
				cleanupState: () => (mode === "already_unconfirmed" ? "unconfirmed" : "running"),
				canForceQuit: () => true,
				stop: vi.fn<DesktopQuitOptions["stop"]>(async () => {
					if (mode === "failed") throw new Error("cleanup error");
					return {
						status: "incomplete",
						safeToExit: false,
						safeToReleaseOwnership: false,
						reasons: ["processes_unconfirmed"],
					};
				}),
				finalize: vi.fn(),
			});
			expect(await owner.request("system_shutdown")).toEqual({ kind: "cancelled" });
			expect(options.confirmUnconfirmedExit).not.toHaveBeenCalled();
			expect(options.inform).not.toHaveBeenCalled();
			expect(options.finalize).not.toHaveBeenCalled();
			expect(options.releasePreflight).toHaveBeenCalledOnce();
		},
	);
	it.each([
		{ method: "get-quit-summary", owned: true, liveProcessCount: 3, pendingLaunches: false },
		{ method: "get-quit-summary", owned: true, liveProcessCount: 0, pendingLaunches: true },
		null,
	] as const)(
		"seals drafts and shuts down on normal Quit without consulting the session summary (%j)",
		async (summary) => {
			const { owner, options } = fixture({
				getSummary: vi.fn(async () => summary),
				confirmSessions: vi.fn(async () => false),
			});
			expect(await owner.request("quit")).toEqual({ kind: "clean" });
			expect(options.preflight).toHaveBeenNthCalledWith(1, "quit");
			expect(options.preflight).toHaveBeenNthCalledWith(2, "quit", true);
			expect(options.getSummary).not.toHaveBeenCalled();
			expect(options.confirmSessions).not.toHaveBeenCalled();
			expect(options.stop).toHaveBeenCalledOnce();
		},
	);
	it("retries a failed first load without stopping recovered sessions and honors a veto on explicit replacement", async () => {
		const { owner, options } = fixture({
			needsFrontendPreflight: () => false,
			confirmSessions: vi.fn(async () => false),
		});
		const ready = {
			selected: true,
			supervisor: { isRunning: () => true, exitCleanupState: options.cleanupState },
			coordinator: owner,
			verifyInstallation: vi.fn(async () => true),
		};
		const navigation = {
			load: vi.fn(async () => undefined).mockRejectedValueOnce(new Error("failed load")),
			stop: vi.fn(),
			hasCommitted: () => false,
			restoreSurvivingDocument: vi.fn(),
			releaseTransition: options.releasePreflight,
		};
		await expect(navigateDesktopDocument(navigation)).rejects.toThrow();
		expect(await prepareDesktopRuntimeStart({ ...ready, intent: "retry" })).toBe("load");
		await navigateDesktopDocument(navigation);
		expect(navigation.load).toHaveBeenCalledTimes(2);
		expect(ready.verifyInstallation).not.toHaveBeenCalled();
		expect(options.getSummary).not.toHaveBeenCalled();
		expect(options.stop).not.toHaveBeenCalled();

		expect(await prepareDesktopRuntimeStart({ ...ready, intent: "restart" })).toBe("cancelled");
		expect(ready.verifyInstallation).toHaveBeenCalledOnce();
		expect(options.confirmSessions).toHaveBeenCalledExactlyOnceWith(
			{ method: "get-quit-summary", owned: true, liveProcessCount: 3, pendingLaunches: false },
			"restart",
		);
		expect(options.stop).not.toHaveBeenCalled();
	});
	it.each(["restart", "update"] as const)("honors a live-session veto for explicit %s", async (reason) => {
		const confirmSessions = vi.fn<DesktopQuitOptions["confirmSessions"]>(async () => false);
		const { owner, options } = fixture({ confirmSessions });
		expect(await owner.request(reason)).toEqual({ kind: "cancelled" });
		expect(confirmSessions).toHaveBeenCalledExactlyOnceWith(
			{ method: "get-quit-summary", owned: true, liveProcessCount: 3, pendingLaunches: false },
			reason,
		);
		expect(options.stop).not.toHaveBeenCalled();
	});
	it("closes a refused startup without fabricating a runtime stop or asking for Force Quit", async () => {
		const { owner, options } = fixture({
			cleanupState: () => "recovery_refused",
			needsFrontendPreflight: () => false,
		});
		expect(await owner.request("quit")).toEqual({ kind: "clean" });
		expect(options.stop).not.toHaveBeenCalled();
		expect(options.confirmUnconfirmedExit).not.toHaveBeenCalled();
	});
	it.each(["quit", "restart", "update"] as const)(
		"handles an admission refusal arriving during %s without force or replacement",
		async (reason) => {
			let refused = false;
			const { owner, options } = fixture({
				cleanupState: () => (refused ? "recovery_refused" : "not_started"),
				needsFrontendPreflight: () => false,
				stop: async () => {
					refused = true;
					return {
						status: "incomplete",
						safeToExit: false,
						safeToReleaseOwnership: false,
						reasons: ["processes_unconfirmed"],
					};
				},
			});
			const commit = vi.fn(async () => undefined);
			expect(await owner.request(reason, commit)).toEqual({ kind: reason === "quit" ? "clean" : "cancelled" });
			expect(options.confirmUnconfirmedExit).not.toHaveBeenCalled();
			if (reason === "quit") expect(options.inform).not.toHaveBeenCalled();
			expect(commit).not.toHaveBeenCalled();
		},
	);
	it.each(["restart", "update"] as const)("a refused startup never authorizes %s", async (reason) => {
		const { owner, options } = fixture({ cleanupState: () => "recovery_refused" });
		const commit = vi.fn(async () => undefined);
		expect(await owner.request(reason, commit)).toEqual({ kind: "cancelled" });
		expect(commit).not.toHaveBeenCalled();
		expect(options.stop).not.toHaveBeenCalled();
	});
	it("rechecks the refused generation after sealing drafts", async () => {
		const { owner } = fixture({
			cleanupState: vi
				.fn<DesktopQuitOptions["cleanupState"]>(() => "running")
				.mockReturnValueOnce("recovery_refused"),
		});
		expect(await owner.request("quit")).toEqual({ kind: "cancelled" });
	});
	it("offers explicit Force Quit for a live helper only after persistence settles", async () => {
		let settled = false;
		const { owner, options } = fixture({
			canForceQuit: () => settled,
			stop: async () => {
				settled = true;
				return {
					status: "incomplete",
					safeToExit: false,
					safeToReleaseOwnership: false,
					reasons: ["processes_unconfirmed"],
				};
			},
		});
		expect(await owner.request("quit")).toEqual({ kind: "forced", cleanup: "unconfirmed" });
		expect(options.confirmUnconfirmedExit).toHaveBeenCalledOnce();
		expect(options.preflight).toHaveBeenLastCalledWith("quit", true);
	});
	it.each(["quit", "restart", "update"] as const)(
		"never treats a bounded shutdown timeout as settled persistence for %s",
		async (reason) => {
			const { owner, options } = fixture({
				// Late proof for an expired waiter must not change what this request authorizes.
				canForceQuit: () => true,
				stop: async () => ({
					status: "incomplete",
					safeToExit: false,
					safeToReleaseOwnership: false,
					reasons: ["deadline"],
				}),
			});
			const commit = vi.fn(async () => undefined);
			expect(await owner.request(reason, commit)).toEqual({ kind: "cancelled" });
			expect(options.confirmUnconfirmedExit).not.toHaveBeenCalled();
			expect(commit).not.toHaveBeenCalled();
		},
	);
	it.each(["restart", "update"] as const)("never offers a settled incomplete helper to %s", async (reason) => {
		const { owner, options } = fixture({
			cleanupState: () => "stopping",
			canForceQuit: () => true,
			getSummary: async () => null,
			stop: async () => ({
				status: "incomplete",
				safeToExit: false,
				safeToReleaseOwnership: false,
				reasons: ["processes_unconfirmed"],
			}),
		});
		const commit = vi.fn(async () => undefined);
		expect(await owner.request(reason, commit)).toEqual({ kind: "cancelled" });
		expect(options.confirmUnconfirmedExit).not.toHaveBeenCalled();
		expect(commit).not.toHaveBeenCalled();
	});
	it("retries a live helper after Keep Open without requiring its fenced session summary", async () => {
		let attempt = 0;
		const { owner, options } = fixture({
			cleanupState: () => "stopping",
			canForceQuit: () => true,
			getSummary: vi.fn(async () => null),
			confirmUnconfirmedExit: vi.fn(async () => false),
			stop: vi.fn(async () =>
				++attempt === 1
					? {
							status: "incomplete" as const,
							safeToExit: false as const,
							safeToReleaseOwnership: false as const,
							reasons: ["processes_unconfirmed" as const],
						}
					: { status: "clean" as const, safeToExit: true as const, safeToReleaseOwnership: true as const },
			),
		});
		expect(await owner.request("quit")).toEqual({ kind: "cancelled" });
		expect(await owner.request("quit")).toEqual({ kind: "clean" });
		expect(options.stop).toHaveBeenCalledTimes(2);
		expect(options.getSummary).not.toHaveBeenCalled();
		expect(options.confirmUnconfirmedExit).toHaveBeenCalledOnce();
	});
	it("cannot force quit if settled proof is invalidated during native confirmation", async () => {
		let settled = true;
		const { owner } = fixture({
			cleanupState: () => "unconfirmed",
			canForceQuit: () => settled,
			confirmUnconfirmedExit: async () => {
				settled = false;
				return true;
			},
		});
		expect(await owner.request("quit")).toEqual({ kind: "cancelled" });
	});
	it("preserves recovery-storage vetoes even when cleanup is unconfirmed", async () => {
		const { owner, options } = fixture({
			cleanupState: () => "unconfirmed",
			preflight: async () => ({ ...READY, decision: "blocked" }),
		});
		expect(await owner.request("quit")).toEqual({ kind: "cancelled" });
		expect(options.confirmUnconfirmedExit).not.toHaveBeenCalled();
	});
	it("never offers unconfirmed cleanup to an update or calls its commit", async () => {
		const { owner, options } = fixture({ cleanupState: () => "unconfirmed" });
		const commit = vi.fn(async () => undefined);
		expect(await owner.request("update", commit)).toEqual({ kind: "cancelled" });
		expect(options.confirmUnconfirmedExit).not.toHaveBeenCalled();
		expect(commit).not.toHaveBeenCalled();
	});
	it("seals drafts after cleanup/evidence before committing an update", async () => {
		const events: string[] = [];
		const { owner } = fixture({
			preflight: async (_reason, seal) => {
				events.push(seal ? "seal" : "preflight");
				return READY;
			},
			stop: async () => {
				events.push("stop");
				return { status: "clean", safeToExit: true, safeToReleaseOwnership: true };
			},
			finalize: async () => {
				events.push("flush");
			},
		});
		expect(
			await owner.request("update", async () => {
				events.push("authorize");
			}),
		).toEqual({ kind: "clean" });
		expect(events).toEqual(["preflight", "seal", "stop", "flush", "seal", "authorize"]);
	});
	it("keeps post-clean draft protection usable after the runtime disconnects", async () => {
		let connected = true;
		const { owner, options } = fixture({
			preflight: vi.fn<DesktopQuitOptions["preflight"]>(async (reason) => ({
				...READY,
				decision: reason === "update" && !connected ? "blocked" : "ready",
				status: { ...READY.status, runtimeConnected: connected },
			})),
			stop: async () => {
				connected = false;
				return { status: "clean", safeToExit: true, safeToReleaseOwnership: true };
			},
		});
		const commit = vi.fn(async () => undefined);
		expect(await owner.request("update", commit)).toEqual({ kind: "clean" });
		expect(options.preflight).toHaveBeenNthCalledWith(1, "update");
		expect(options.preflight).toHaveBeenLastCalledWith("quit", true);
		expect(commit).toHaveBeenCalledOnce();
	});
	it("refuses competing transitions while a clean update commit is pending", async () => {
		let commit: () => void = () => undefined;
		const authorization = new Promise<void>((resolve) => {
			commit = resolve;
		});
		const { owner } = fixture();
		const update = owner.request("update", () => authorization);
		await vi.waitFor(() => expect(owner.isPending()).toBe(true));
		expect(await owner.request("quit")).toEqual({ kind: "cancelled" });
		expect(await owner.request("restart")).toEqual({ kind: "cancelled" });
		expect(await owner.request("update")).toEqual({ kind: "cancelled" });
		expect(owner.isNormalQuitPending()).toBe(false);
		commit();
		expect(await update).toEqual({ kind: "clean" });
	});
	it("cancels an update if its draft seal cannot be renewed after authorization", async () => {
		let valid = true;
		const { owner, options } = fixture({
			isSealValid: () => valid,
			preflight: async () => (valid ? READY : DIRTY),
		});
		expect(
			await owner.request("update", async () => {
				valid = false;
			}),
		).toEqual({ kind: "cancelled" });
		expect(options.stop).toHaveBeenCalledOnce();
		expect(options.releasePreflight).toHaveBeenCalledOnce();
	});
	it("does not attach update authorization to an ordinary quit already in progress", async () => {
		const { owner } = fixture();
		const quitting = owner.request("quit");
		const commit = vi.fn(async () => undefined);
		expect(await owner.request("update", commit)).toEqual({ kind: "cancelled" });
		expect(await quitting).toEqual({ kind: "clean" });
		expect(commit).not.toHaveBeenCalled();
	});
	it("serializes runtime restart and Quit without duplicating shutdown", async () => {
		const { owner, options } = fixture();
		expect(owner.isPending()).toBe(false);
		const restart = owner.request("restart");
		expect(owner.isPending()).toBe(true);
		const quit = owner.request("quit");
		expect(quit).toBe(restart);
		expect(owner.isNormalQuitPending()).toBe(true);
		expect(await restart).toEqual({ kind: "clean" });
		expect(owner.isPending()).toBe(false);
		expect(options.stop).toHaveBeenCalledOnce();
		expect(options.preflight).toHaveBeenNthCalledWith(2, "restart", true);
	});
	it("keeps dirty-editor vetoes authoritative before stopping any session", async () => {
		const { owner, options } = fixture({ preflight: async () => DIRTY });
		expect(await owner.request("quit")).toEqual({ kind: "cancelled" });
		expect(options.stop).not.toHaveBeenCalled();
		expect(options.releasePreflight).toHaveBeenCalledOnce();
	});
	it("rechecks drafts created while a native session-confirmation dialog was open", async () => {
		let dirty = false;
		const { owner, options } = fixture({
			preflight: async () => (dirty ? DIRTY : READY),
			confirmSessions: async () => {
				dirty = true;
				return true;
			},
		});
		expect(await owner.request("restart")).toEqual({ kind: "cancelled" });
		expect(options.stop).not.toHaveBeenCalled();
	});
	it("requires a fresh sealed draft check after Force Quit confirmation", async () => {
		let dirty = false;
		const { owner, options } = fixture({
			cleanupState: () => "unconfirmed",
			preflight: async () => (dirty ? DIRTY : { ...READY, status: { ...READY.status, runtimeConnected: false } }),
			confirmUnconfirmedExit: async () => {
				dirty = true;
				return true;
			},
		});
		expect(await owner.request("quit")).toEqual({ kind: "cancelled" });
		expect(options.stop).not.toHaveBeenCalled();
	});
	it("labels an explicit normal force exit unconfirmed and never offers it to restarts", async () => {
		const normal = fixture({ cleanupState: () => "unconfirmed" });
		expect(await normal.owner.request("quit")).toEqual({ kind: "forced", cleanup: "unconfirmed" });
		const restart = fixture({ cleanupState: () => "unconfirmed" });
		expect(await restart.owner.request("restart")).toEqual({ kind: "cancelled" });
		expect(restart.options.confirmUnconfirmedExit).not.toHaveBeenCalled();
	});
	it("does not ask to stop sessions when restarting an attached desktop runtime", async () => {
		const { owner, options } = fixture({
			getSummary: async () => ({
				method: "get-quit-summary",
				owned: false,
				liveProcessCount: 0,
				pendingLaunches: false,
			}),
		});
		expect(await owner.request("restart")).toEqual({ kind: "clean" });
		expect(options.confirmSessions).not.toHaveBeenCalled();
	});
	it("cannot restart after the renderer seal expired during shutdown", async () => {
		let checks = 0;
		const { owner } = fixture({
			isSealValid: () => ++checks === 1,
			preflight: async (reason, seal) => (reason === "restart" && seal && checks > 0 ? null : READY),
		});
		expect(await owner.request("restart")).toEqual({ kind: "cancelled" });
	});
	it("waits for bounded startup-owned work before declaring a startup Quit clean", async () => {
		let finishPreparation: () => void = () => undefined;
		const preparation = new Promise<void>((resolve) => {
			finishPreparation = resolve;
		});
		let stopped = false;
		const { owner } = fixture({
			needsFrontendPreflight: () => false,
			cleanupState: () => "not_started",
			stop: async () => {
				await preparation;
				stopped = true;
				return { status: "clean", safeToExit: true, safeToReleaseOwnership: true };
			},
		});
		const quitting = owner.request("quit");
		await Promise.resolve();
		expect(stopped).toBe(false);
		finishPreparation();
		expect(await quitting).toEqual({ kind: "clean" });
	});
	it.each(["stop", "finalize"])("requires a seal for a product document that appears during %s", async (phase) => {
		let loaded = false;
		const preflight = vi.fn(async () => DIRTY);
		const { owner, options } = fixture({
			needsFrontendPreflight: () => loaded,
			preflight,
			stop: async () => {
				loaded = phase === "stop";
				return { status: "clean", safeToExit: true, safeToReleaseOwnership: true };
			},
			finalize: async () => {
				loaded = true;
			},
		});
		expect(await owner.request("quit")).toEqual({ kind: "cancelled" });
		expect(preflight).toHaveBeenCalledExactlyOnceWith("quit", true);
		expect(options.releasePreflight).toHaveBeenCalledOnce();
	});

	it("does not authorize an update when exit preparation fails after a clean stop", async () => {
		const { owner, options } = fixture({
			finalize: async () => {
				throw new Error("Teardown failed");
			},
		});
		const authorize = vi.fn(async () => undefined);
		expect(await owner.request("update", authorize)).toEqual({ kind: "cancelled" });
		expect(authorize).not.toHaveBeenCalled();
		expect(options.releasePreflight).toHaveBeenCalledOnce();
	});

	it("releases the lease and cancels if final draft renewal throws", async () => {
		let expired = false;
		const { owner, options } = fixture({
			isSealValid: () => !expired,
			finalize: async () => {
				expired = true;
			},
			preflight: async () => {
				if (expired) throw new Error("Document unavailable");
				return READY;
			},
		});
		expect(await owner.request("quit")).toEqual({ kind: "cancelled" });
		expect(options.releasePreflight).toHaveBeenCalledOnce();
		expect(owner.isPending()).toBe(false);
	});

	it("retains a clean shutdown receipt while still protecting offline drafts", async () => {
		const offline = { ...READY, status: { ...READY.status, runtimeConnected: false } };
		const clean = fixture({ cleanupState: () => "clean", preflight: async () => offline });
		expect(await clean.owner.request("quit")).toEqual({ kind: "clean" });
		const dirty = fixture({ cleanupState: () => "clean", preflight: async () => DIRTY });
		expect(await dirty.owner.request("quit")).toEqual({ kind: "cancelled" });
		const uncertain = fixture({ cleanupState: () => "unconfirmed", preflight: async () => offline });
		expect(await uncertain.owner.request("restart")).toEqual({ kind: "cancelled" });
	});
	it("renews the renderer seal if final evidence flushing outlasts its deadline", async () => {
		let valid = true;
		const { owner, options } = fixture({
			isSealValid: () => valid,
			finalize: async () => {
				valid = false;
			},
			preflight: async (_reason, seal) => (seal && !valid ? DIRTY : READY),
		});
		expect(await owner.request("quit")).toEqual({ kind: "cancelled" });
		expect(options.releasePreflight).toHaveBeenCalledOnce();
	});
});
