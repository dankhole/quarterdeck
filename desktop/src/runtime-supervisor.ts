import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
	type DesktopDiagnosticsPayload,
	desktopDiagnosticsPayloadSchema,
} from "../../src/core/api/desktop-diagnostics.js";
import {
	type DesktopControlMessage,
	type DesktopControlResultMessage,
	type DesktopReadyMessage,
	type DesktopStartupFailureMessage,
	type DesktopStartupMessage,
	desktopChildMessageSchema,
	QUARTERDECK_DESKTOP_ORIGIN,
	QUARTERDECK_DESKTOP_RUNTIME_PROTOCOL_VERSION,
} from "../../src/core/api/desktop-runtime-protocol.js";
import { QUARTERDECK_RUNTIME_PROTOCOL_VERSION } from "../../src/core/api/runtime-protocol.js";
import type { RuntimeShutdownOutcome } from "../../src/core/api/runtime-shutdown.js";
import type { DesktopHostEffectIdentity } from "./desktop-host-effects.js";
import type { DesktopInstallationAdmission } from "./installation-preflight.js";
import type { DesktopRuntimeLaunchConfig } from "./launch-config.js";
import { sanitizeDesktopHelperEnvironment } from "./launch-environment.js";
import { DesktopRecoveryHelper, type DesktopRecoveryHelperResult } from "./recovery-helper.js";
import type { RuntimeBundle } from "./runtime-bundle.js";
import { runtimeOrigin } from "./security-policy.js";

export interface RuntimeSupervisorEvidence {
	helperPid: number | null;
	phase: "starting" | "ready" | "stopping" | "stopped" | "failed";
	generation: string | null;
	runtimeOrigin: string | null;
}

export interface RuntimeSupervisorOptions {
	bundle: RuntimeBundle;
	launch: DesktopRuntimeLaunchConfig;
	environment: NodeJS.ProcessEnv;
	installationAdmission?: DesktopInstallationAdmission;
	startupDeadlineMs?: number;
	shutdownDeadlineMs?: number;
	spawnChild?: (executable: string, args: string[], options: SpawnOptions) => ChildProcess;
	onEvidence: (evidence: RuntimeSupervisorEvidence) => void;
	onUnexpectedExit: () => void;
	onPrivateMessage?: (message: unknown, sender: ChildProcess) => void;
}

interface ChildGeneration {
	child: ChildProcess;
	startupId: string;
	clientToken: string;
	ready: DesktopReadyMessage | null;
	cleanupOwnership: DesktopReadyMessage["ownership"] | null;
	recoveryRefused: boolean;
	exited: boolean;
	exit: Promise<number | null>;
	shutdown: Promise<RuntimeShutdownOutcome> | null;
	shutdownOutcome: RuntimeShutdownOutcome | null;
	persistenceSettled: boolean;
	diagnosticsSending: boolean;
	diagnosticsQueued: DesktopDiagnosticsPayload | null;
}

export interface SupervisedRuntime {
	origin: string;
	generation: string;
	clientToken: string;
	ownership: "owned" | "attached";
	instanceId: string;
	diagnosticInstanceId: string | null;
}

const CLEAN: RuntimeShutdownOutcome = { status: "clean", safeToExit: true, safeToReleaseOwnership: true };
const UNCONFIRMED: RuntimeShutdownOutcome = {
	status: "incomplete",
	safeToExit: false,
	safeToReleaseOwnership: false,
	reasons: ["processes_unconfirmed"],
};
const DEADLINE: RuntimeShutdownOutcome = {
	status: "incomplete",
	safeToExit: false,
	safeToReleaseOwnership: false,
	reasons: ["deadline"],
};

export class RuntimeStartupError extends Error {
	constructor(readonly code: DesktopStartupFailureMessage["code"] = "startup_failed") {
		super("The desktop runtime could not become ready.");
	}
}

/** The helper's private IPC is the sole readiness/shutdown authority, never stdout or port occupancy. */
export class RuntimeSupervisor {
	private active: ChildGeneration | null = null;
	private readonly recoveryHelper: DesktopRecoveryHelper;

	constructor(private readonly options: RuntimeSupervisorOptions) {
		this.recoveryHelper = new DesktopRecoveryHelper(options);
	}

	isRunning(): boolean {
		return this.active !== null && !this.active.exited;
	}

	isRecoveryRunning(): boolean {
		return this.recoveryHelper.isRunning();
	}

	recoverPriorSessions(): Promise<DesktopRecoveryHelperResult> {
		if (this.isRunning()) return Promise.resolve("unavailable");
		return this.recoveryHelper.run();
	}

	async start(): Promise<SupervisedRuntime> {
		if (this.isRunning()) throw new Error("The desktop helper is already running.");
		if (this.isRecoveryRunning()) throw new Error("The desktop recovery check is still running.");
		const { bundle, launch } = this.options;
		if (launch.synthetic && !launch.hostSimulationConfigPath)
			throw new Error("Synthetic launch requires host simulation.");
		// The bundled Node (22.22.2 or newer) supports OS trust via this flag.
		const argumentsForRuntime = [
			"--use-system-ca",
			bundle.cliPath,
			"--internal-runtime",
			"--host",
			"127.0.0.1",
			"--port",
			"auto",
		];
		if (launch.synthetic && launch.hostSimulationConfigPath)
			argumentsForRuntime.push("--no-native-ui", "--simulate-host-integrations", launch.hostSimulationConfigPath);
		const environment = sanitizeDesktopHelperEnvironment(this.options.environment, bundle.nodePath);
		if (
			!Object.keys(environment).some(
				(key) => (process.platform === "win32" ? key.toUpperCase() : key) === "UV_THREADPOOL_SIZE",
			)
		) {
			environment.UV_THREADPOOL_SIZE = "16";
		}
		delete environment.QUARTERDECK_DESKTOP_LAB_CONFIG;
		if (launch.synthetic && launch.labConfigPath) environment.QUARTERDECK_DESKTOP_LAB_CONFIG = launch.labConfigPath;
		delete environment.QUARTERDECK_AGENT_LAB;
		if (launch.synthetic) environment.QUARTERDECK_AGENT_LAB = "1";
		const child = (this.options.spawnChild ?? spawn)(bundle.nodePath, argumentsForRuntime, {
			cwd: launch.projectPath,
			env: {
				...environment,
				QUARTERDECK_STATE_HOME: launch.stateHome,
				QUARTERDECK_DESKTOP_CHILD: "1",
				...(this.options.installationAdmission
					? {
							QUARTERDECK_INSTALLATION_LOCK_FD: "4",
							QUARTERDECK_INSTALLATION_LOCK_PATH: this.options.installationAdmission.path,
						}
					: {}),
			},
			// Duplicate the already admitted open file description before Node loads any bundled code.
			stdio: this.options.installationAdmission
				? ["pipe", "ignore", "ignore", "ipc", this.options.installationAdmission.fd]
				: ["pipe", "ignore", "ignore", "ipc"],
			// The admitted Windows app's native job already owns this child. A
			// detached Node spawn prevents a console and preserves IPC shutdown on main-process loss.
			detached: process.platform === "win32" && Boolean(this.options.installationAdmission),
		});
		let resolveExit: (code: number | null) => void = () => undefined;
		const current: ChildGeneration = {
			child,
			startupId: randomUUID(),
			clientToken: randomBytes(32).toString("base64url"),
			ready: null,
			cleanupOwnership: null,
			recoveryRefused: false,
			exited: false,
			exit: new Promise((resolve) => {
				resolveExit = resolve;
			}),
			shutdown: null,
			shutdownOutcome: null,
			persistenceSettled: false,
			diagnosticsSending: false,
			diagnosticsQueued: null,
		};
		this.active = current;
		child.on("message", (message: unknown) => this.options.onPrivateMessage?.(message, child));
		this.evidence(current, "starting");
		child.once("exit", (code) => {
			current.exited = true;
			resolveExit(code);
			this.evidence(current, code === 0 ? "stopped" : "failed");
			// After a bounded refusal the window is staying open. Retire its runtime
			// selection even if the helper eventually finishes that original stop.
			if (current.ready && (!current.shutdown || current.shutdownOutcome === DEADLINE) && this.active === current)
				this.options.onUnexpectedExit();
		});
		child.on("error", () => {
			if (!child.pid) {
				current.exited = true;
				resolveExit(null);
			}
		});
		const ready = await new Promise<DesktopReadyMessage>((resolve, reject) => {
			const cleanup = (): void => {
				clearTimeout(timer);
				child.off("message", onMessage);
				child.off("error", onError);
				child.off("exit", onExit);
			};
			const fail = (code: DesktopStartupFailureMessage["code"] = "startup_failed"): void => {
				cleanup();
				reject(new RuntimeStartupError(code));
			};
			const onError = (): void => fail();
			const onExit = (): void => fail();
			const onMessage = (message: unknown): void => {
				const parsed = desktopChildMessageSchema.safeParse(message);
				if (!parsed.success || parsed.data.startupId !== current.startupId) return;
				if (parsed.data.type === "quarterdeck:desktop-failed") {
					current.recoveryRefused =
						parsed.data.code === "recovery_custody_unconfirmed" ||
						parsed.data.code === "prior_processes_live" ||
						parsed.data.code === "recovery_evidence_unverifiable";
					fail(parsed.data.code);
					return;
				}
				if (parsed.data.type !== "quarterdeck:desktop-ready") return;
				if (
					parsed.data.browserProtocolVersion !== QUARTERDECK_RUNTIME_PROTOCOL_VERSION ||
					(parsed.data.ownership === "owned" && parsed.data.packageVersion !== bundle.version)
				) {
					fail("incompatible_runtime");
					return;
				}
				try {
					runtimeOrigin(parsed.data.runtimeOrigin);
				} catch {
					fail();
					return;
				}
				cleanup();
				current.cleanupOwnership = parsed.data.ownership;
				resolve(parsed.data);
			};
			// Expire admission irrevocably, but keep validating the handshake until
			// ready, failure or exit. A late reply can establish only cleanup ownership.
			const timer = setTimeout(() => reject(new RuntimeStartupError()), this.options.startupDeadlineMs ?? 30_000);
			child.on("message", onMessage);
			child.once("error", onError);
			child.once("exit", onExit);
			const startup: DesktopStartupMessage = {
				type: "quarterdeck:desktop-startup",
				protocolVersion: QUARTERDECK_DESKTOP_RUNTIME_PROTOCOL_VERSION,
				startupId: current.startupId,
				clientToken: current.clientToken,
				allowedOrigins: [QUARTERDECK_DESKTOP_ORIGIN],
			};
			child.send(startup, (error) => {
				if (error) fail();
			});
		}).catch(async (error: unknown) => {
			this.evidence(current, "failed");
			if (!current.exited && !current.shutdownOutcome && this.active === current) await this.stop();
			throw error;
		});
		if (current.exited || this.active !== current) throw new Error("Desktop startup was interrupted.");
		if (current.shutdown || current.shutdownOutcome) throw new Error("Desktop startup was interrupted.");
		current.ready = ready;
		this.evidence(current, "ready");
		return {
			origin: ready.runtimeOrigin,
			generation: ready.runtimeGeneration,
			clientToken: current.clientToken,
			ownership: ready.ownership,
			instanceId: ready.instanceId,
			diagnosticInstanceId: ready.diagnosticInstanceId,
		};
	}

	stop(): Promise<RuntimeShutdownOutcome> {
		const current = this.active;
		if (!current) return Promise.resolve(CLEAN);
		if (current.shutdown) return current.shutdown;
		if (current.exited) return Promise.resolve(this.exitCleanupState() === "clean" ? CLEAN : UNCONFIRMED);
		this.evidence(current, "stopping");
		// A new attempt may perform persistence again; an earlier receipt cannot
		// authorize force exit while the retry is in flight.
		current.persistenceSettled = false;
		// Bound the UI response, not the lifetime of the authenticated request.
		// Keep a single listener and attempt until the helper replies or exits.
		current.shutdown = new Promise((resolve) => {
			const timer = setTimeout(() => {
				current.shutdownOutcome = DEADLINE;
				resolve(DEADLINE);
			}, this.options.shutdownDeadlineMs ?? 15_000);
			const settle = (outcome: RuntimeShutdownOutcome): void => {
				clearTimeout(timer);
				current.shutdownOutcome = current.recoveryRefused ? UNCONFIRMED : outcome;
				current.shutdown = null;
				resolve(current.shutdownOutcome);
			};
			void this.requestShutdown(current).then(settle, () => settle(UNCONFIRMED));
		});
		return current.shutdown;
	}

	exitCleanupState(): "not_started" | "running" | "stopping" | "clean" | "unconfirmed" | "recovery_refused" {
		const current = this.active;
		if (!current) return "not_started";
		if (!current.exited) return current.shutdown || current.shutdownOutcome ? "stopping" : "running";
		// A refused admission never acquired custody of the prior generation.
		// Its helper's exit is not a cleanup receipt for that generation.
		if (current.recoveryRefused && !current.ready) return "recovery_refused";
		if (!current.child.pid || current.cleanupOwnership === "attached" || current.shutdownOutcome?.status === "clean")
			return "clean";
		return "unconfirmed";
	}

	/** Deliberate app abandonment is not proof of process cleanup or ownership release. */
	canForceQuit(): boolean {
		const current = this.active;
		if (!current) return false;
		if (current.exited) return this.exitCleanupState() === "unconfirmed";
		return (
			current.cleanupOwnership === "owned" &&
			current.shutdown === null &&
			current.shutdownOutcome?.status === "incomplete" &&
			current.persistenceSettled
		);
	}

	hostEffectIdentity(): DesktopHostEffectIdentity | null {
		const current = this.active;
		if (!current?.ready || current.exited) return null;
		return {
			sender: current.child,
			startupId: current.startupId,
			runtimeGeneration: current.ready.runtimeGeneration,
			ownership: current.ready.ownership,
			synthetic: this.options.launch.synthetic,
			stopping: current.shutdown !== null || current.shutdownOutcome !== null,
		};
	}

	/** One in-flight IPC write and one bounded canonical tail; no diagnostics can authorize lifecycle effects. */
	sendDiagnostics(payload: DesktopDiagnosticsPayload): boolean {
		const current = this.active;
		const parsed = desktopDiagnosticsPayloadSchema.safeParse(payload);
		if (
			!parsed.success ||
			!current?.ready ||
			current.exited ||
			current.shutdown ||
			current.shutdownOutcome ||
			!current.child.connected
		)
			return false;
		if (current.diagnosticsSending) {
			const previous = current.diagnosticsQueued;
			current.diagnosticsQueued =
				previous?.desktopInstanceId === parsed.data.desktopInstanceId
					? {
							desktopInstanceId: previous.desktopInstanceId,
							records: [...previous.records, ...parsed.data.records].slice(-100),
						}
					: parsed.data;
			return true;
		}
		current.diagnosticsSending = true;
		try {
			current.child.send(
				{
					type: "quarterdeck:desktop-diagnostics",
					protocolVersion: QUARTERDECK_DESKTOP_RUNTIME_PROTOCOL_VERSION,
					startupId: current.startupId,
					payload: parsed.data,
				},
				(error) => {
					current.diagnosticsSending = false;
					const queued = current.diagnosticsQueued;
					current.diagnosticsQueued = null;
					if (!error && queued && this.active === current) this.sendDiagnostics(queued);
				},
			);
			return true;
		} catch {
			current.diagnosticsSending = false;
			current.diagnosticsQueued = null;
			return false;
		}
	}

	async control(
		method: DesktopControlMessage["method"],
		deadlineMs = 5000,
	): Promise<DesktopControlResultMessage["result"] | null> {
		const current = this.active;
		if (!current || current.exited || current.shutdown || current.shutdownOutcome || !current.ready) return null;
		const requestId = randomUUID();
		return await new Promise((resolve) => {
			let finished = false;
			const finish = (result: DesktopControlResultMessage["result"] | null): void => {
				if (finished) return;
				finished = true;
				clearTimeout(timer);
				current.child.off("message", onMessage);
				resolve(result);
			};
			const onMessage = (message: unknown): void => {
				const parsed = desktopChildMessageSchema.safeParse(message);
				if (
					!parsed.success ||
					parsed.data.type !== "quarterdeck:desktop-control-result" ||
					parsed.data.startupId !== current.startupId ||
					parsed.data.requestId !== requestId
				)
					return;
				if (parsed.data.result.method === method || parsed.data.result.method === "failed")
					finish(parsed.data.result);
			};
			const timer = setTimeout(() => finish(null), deadlineMs);
			current.child.on("message", onMessage);
			void current.exit.then(() => finish(null));
			current.child.send(
				{
					type: "quarterdeck:desktop-control",
					protocolVersion: QUARTERDECK_DESKTOP_RUNTIME_PROTOCOL_VERSION,
					startupId: current.startupId,
					requestId,
					method,
				},
				(error) => {
					if (error) finish(null);
				},
			);
		});
	}

	private async requestShutdown(current: ChildGeneration): Promise<RuntimeShutdownOutcome> {
		const requestId = randomUUID();
		return await new Promise<RuntimeShutdownOutcome>((resolve) => {
			let result: RuntimeShutdownOutcome | null = null;
			let finished = false;
			const finish = (outcome: RuntimeShutdownOutcome): void => {
				if (finished) return;
				finished = true;
				current.child.off("exit", onExit);
				current.child.off("close", onClose);
				current.child.off("message", onMessage);
				resolve(outcome);
			};
			const onMessage = (message: unknown): void => {
				const parsed = desktopChildMessageSchema.safeParse(message);
				if (
					!parsed.success ||
					parsed.data.type !== "quarterdeck:desktop-shutdown-result" ||
					parsed.data.startupId !== current.startupId ||
					parsed.data.requestId !== requestId
				)
					return;
				result = parsed.data.outcome;
				current.persistenceSettled = parsed.data.persistenceSettled === true;
				if (result.status === "incomplete") finish(result);
				else if (parsed.data.persistenceSettled === false) result = UNCONFIRMED;
			};
			const onClose = (code: number | null): void =>
				finish(result?.status === "clean" && code === 0 ? result : UNCONFIRMED);
			const onExit = (code: number | null): void => {
				// Exit can precede the last buffered IPC message. If the receipt
				// is still missing, wait for channel drain before classifying it.
				if (result || code !== 0) onClose(code);
			};
			current.child.on("message", onMessage);
			current.child.once("exit", onExit);
			current.child.once("close", onClose);
			try {
				current.child.send(
					{
						type: "quarterdeck:desktop-shutdown",
						protocolVersion: QUARTERDECK_DESKTOP_RUNTIME_PROTOCOL_VERSION,
						startupId: current.startupId,
						requestId,
					},
					(error) => {
						if (error) finish(UNCONFIRMED);
					},
				);
			} catch {
				finish(UNCONFIRMED);
			}
		});
	}

	private evidence(current: ChildGeneration, phase: RuntimeSupervisorEvidence["phase"]): void {
		try {
			this.options.onEvidence({
				helperPid: current.child.pid ?? null,
				phase,
				generation: current.ready?.runtimeGeneration ?? null,
				runtimeOrigin: current.ready?.runtimeOrigin ?? null,
			});
		} catch {
			/* Observers cannot interrupt owned-child lifecycle handling. */
		}
	}
}
