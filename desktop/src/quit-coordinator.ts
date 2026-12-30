import type { DesktopControlResultMessage } from "../../src/core/api/desktop-runtime-protocol.js";
import type { RuntimeShutdownOutcome } from "../../src/core/api/runtime-shutdown.js";
import type { DesktopQuitPreflightResponse } from "../../src/shared/desktop-bridge-contract.js";

export type DesktopSessionConfirmationReason = "restart" | "update";
export type DesktopCloseReason = "quit" | "system_shutdown";
export type DesktopQuitReason = DesktopCloseReason | DesktopSessionConfirmationReason;
export type DesktopQuitResult = { kind: "clean" } | { kind: "forced"; cleanup: "unconfirmed" } | { kind: "cancelled" };
export type DesktopQuitSummary = Extract<DesktopControlResultMessage["result"], { method: "get-quit-summary" }>;

export interface DesktopQuitOptions {
	needsFrontendPreflight: () => boolean;
	cleanupState: () => "not_started" | "running" | "stopping" | "clean" | "unconfirmed" | "recovery_refused";
	/** Requires fenced/drained persistence (or helper death), never just shutdown completion. */
	canForceQuit?: () => boolean;
	preflight: (reason: DesktopQuitReason, seal?: boolean) => Promise<DesktopQuitPreflightResponse | null>;
	isSealValid: (response: DesktopQuitPreflightResponse) => boolean;
	releasePreflight: () => void;
	getSummary: () => Promise<DesktopQuitSummary | null>;
	stop: () => Promise<RuntimeShutdownOutcome>;
	confirmSessions: (summary: DesktopQuitSummary, reason: DesktopSessionConfirmationReason) => Promise<boolean>;
	confirmUnconfirmedExit: () => Promise<boolean>;
	inform: (reason: "frontend_unavailable" | "runtime_unavailable" | "shutdown_incomplete") => Promise<void>;
	onStopping: (stopping: boolean) => void;
	finalize?: (result: Exclude<DesktopQuitResult, { kind: "cancelled" }>, reason: DesktopQuitReason) => Promise<void>;
}

/** One lease protects drafts and coordinates cleanup across Quit, runtime restart, and update. */
export class DesktopQuitCoordinator {
	private pending: Promise<DesktopQuitResult> | null = null;
	private pendingReason: DesktopQuitReason | null = null;
	private normalQuitPending = false;
	private lastSeal: DesktopQuitPreflightResponse | true | null = null;

	constructor(private readonly options: DesktopQuitOptions) {}

	isNormalQuitPending(): boolean {
		return this.normalQuitPending;
	}

	isPending(): boolean {
		return this.pending !== null;
	}

	cancelNormalQuit(): void {
		this.normalQuitPending = false;
	}

	request(reason: DesktopQuitReason, commitCleanUpdate?: () => Promise<void>): Promise<DesktopQuitResult> {
		// Update and Windows shutdown cannot borrow another transition's approval or commit.
		if (
			this.pending &&
			(reason === "update" ||
				this.pendingReason === "update" ||
				(this.pendingReason !== reason &&
					(reason === "system_shutdown" || this.pendingReason === "system_shutdown")))
		)
			return Promise.resolve({ kind: "cancelled" });
		if (reason === "quit" || reason === "system_shutdown") this.normalQuitPending = true;
		if (this.pending) return this.pending;
		this.pendingReason = reason;
		this.pending = this.perform(reason)
			.then(async (result) => {
				// The clean stop is authoritative. Later seals protect drafts while the renderer is offline;
				// the initial update preflight still requires the frontend's connected-runtime check.
				const finalSealReason = reason === "update" && result.kind === "clean" ? "quit" : reason;
				if (result.kind !== "cancelled" && this.options.finalize) {
					await this.options.finalize(result, reason);
					if (!(await this.ensureSeal(finalSealReason))) result = { kind: "cancelled" };
				}
				if (reason === "update" && result.kind === "clean" && commitCleanUpdate) {
					try {
						// Authorization follows verified cleanup and the final draft seal, while the quit lease is held.
						if (!(await this.sealFrontend(finalSealReason))) result = { kind: "cancelled" };
						else {
							await commitCleanUpdate();
							if (!(await this.ensureSeal(finalSealReason))) result = { kind: "cancelled" };
						}
					} catch {
						result = { kind: "cancelled" };
					}
				}
				return result;
			})
			.catch(async () => {
				try {
					if (reason !== "system_shutdown") await this.options.inform("shutdown_incomplete");
				} catch {
					/* Presentation cannot authorize exit. */
				}
				return { kind: "cancelled" } as const;
			})
			.then((result) => {
				if (result.kind === "cancelled") this.options.releasePreflight();
				return result;
			})
			.finally(() => {
				this.options.onStopping(false);
				this.pending = null;
				this.pendingReason = null;
			});
		return this.pending;
	}

	private async perform(reason: DesktopQuitReason): Promise<DesktopQuitResult> {
		const cleanup = this.options.cleanupState();
		const closing = reason === "quit" || reason === "system_shutdown";
		if (this.options.needsFrontendPreflight()) {
			const frontend = await this.options.preflight(reason);
			if (!frontend) {
				if (reason !== "system_shutdown") await this.options.inform("frontend_unavailable");
				return { kind: "cancelled" };
			}
			if (frontend.decision !== "ready") return { kind: "cancelled" };
		}
		// A recovery refusal is about an earlier run. Once this helper has exited,
		// ordinary Quit has no runtime to stop. Never turn that into a cleanup
		// receipt for the earlier run or permission to replace the installation.
		if (cleanup === "recovery_refused") {
			if (!closing || !(await this.sealFrontend(reason))) return { kind: "cancelled" };
			this.options.onStopping(true);
			return this.options.cleanupState() === "recovery_refused" ? { kind: "clean" } : { kind: "cancelled" };
		}
		if (cleanup === "unconfirmed") {
			if (reason === "quit") return await this.forceQuit();
			return { kind: "cancelled" };
		}
		// Closing needs no advisory summary; stop owns authoritative cleanup and custody checks.
		if (!closing && cleanup === "running") {
			const summary = await this.options.getSummary();
			if (!summary) {
				await this.options.inform("runtime_unavailable");
				return { kind: "cancelled" };
			}
			if (
				summary.owned &&
				(summary.liveProcessCount > 0 || summary.pendingLaunches) &&
				!(await this.options.confirmSessions(summary, reason))
			)
				return { kind: "cancelled" };
		}
		// Seal drafts before shutdown, including after any native session confirmation.
		const seal = await this.sealFrontend(reason);
		if (!seal) return { kind: "cancelled" };
		this.options.onStopping(true);
		const outcome = await this.options.stop();
		if (outcome.status === "clean") {
			if (!(await this.ensureSeal(reason === "update" ? "quit" : reason))) return { kind: "cancelled" };
			return { kind: "clean" };
		}
		// Startup may have refused prior custody while Quit was waiting for the
		// helper to exit. This closes only the startup screen, never an update.
		if (closing && this.options.cleanupState() === "recovery_refused") {
			if (!(await this.ensureSeal(reason)) || this.options.cleanupState() !== "recovery_refused")
				return { kind: "cancelled" };
			return { kind: "clean" };
		}
		// A late receipt can change the supervisor's state after this wait expired.
		// Never turn a timeout into an invitation to abandon the helper.
		if (reason === "quit" && !outcome.reasons.includes("deadline") && this.canForceQuit())
			return await this.forceQuit();
		// Windows owns its shutdown UI. Do not open a second modal that can
		// stall sign-out indefinitely, or authorize an unconfirmed exit ourselves.
		if (reason !== "system_shutdown") await this.options.inform("shutdown_incomplete");
		return { kind: "cancelled" };
	}

	private canForceQuit(): boolean {
		return this.options.canForceQuit?.() ?? this.options.cleanupState() === "unconfirmed";
	}

	private async forceQuit(): Promise<DesktopQuitResult> {
		if (!this.canForceQuit() || !(await this.options.confirmUnconfirmedExit())) return { kind: "cancelled" };
		if (!(await this.sealFrontend("quit")) || !this.canForceQuit()) return { kind: "cancelled" };
		return { kind: "forced", cleanup: "unconfirmed" };
	}

	private async ensureSeal(reason: DesktopQuitReason): Promise<boolean> {
		// A startup surface had no drafts to seal. That exemption cannot follow
		// a product document that finished loading while shutdown was pending.
		if (this.lastSeal === true && !this.options.needsFrontendPreflight()) return true;
		if (this.lastSeal && this.lastSeal !== true && this.options.isSealValid(this.lastSeal)) return true;
		return Boolean(await this.sealFrontend(reason));
	}

	private async sealFrontend(reason: DesktopQuitReason): Promise<DesktopQuitPreflightResponse | true | null> {
		if (!this.options.needsFrontendPreflight()) {
			this.lastSeal = true;
			return true;
		}
		const response = await this.options.preflight(reason, true);
		this.lastSeal = response?.decision === "ready" && this.options.isSealValid(response) ? response : null;
		return this.lastSeal;
	}
}
