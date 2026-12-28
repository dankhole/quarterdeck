import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeTaskSessionSummary,
	RuntimeTerminalWsClientMessage,
	RuntimeTerminalWsServerMessage,
} from "@/runtime/types";
import { SlotSocketManager } from "@/terminal/slot-socket-manager";
import type { TerminalImagePasteWriter } from "@/terminal/terminal-input";
import { generateTerminalClientId } from "@/terminal/terminal-socket-utils";
import type { TerminalWriteOptions } from "@/terminal/terminal-write-options";
import { createClientLogger } from "@/utils/client-logger";

const log = createClientLogger("terminal-session-handle");
const CONNECTION_READY_FALLBACK_MS = 1500;

export interface PersistentTerminalSubscriber {
	onConnectionReady?: (taskId: string) => void;
	/** The live session reported on the current control connection when input is ready, or null. */
	onInputSessionChange?: (summary: RuntimeTaskSessionSummary | null) => void;
	onContentPending?: (pending: boolean) => void;
	onLastError?: (message: string | null) => void;
	onSummary?: (summary: RuntimeTaskSessionSummary) => void;
	onOutputText?: (text: string) => void;
	onExit?: (taskId: string, exitCode: number | null) => void;
}

type ReconnectReason = "session_instance_changed" | "socket_pair_disconnected" | "project_relocated";

interface TerminalSessionHandleCallbacks {
	enqueueWrite: (data: string | Uint8Array, options?: TerminalWriteOptions) => void;
	applyRestore: (snapshot: string, cols: number | null | undefined, rows: number | null | undefined) => Promise<void>;
	onSummaryStateChange: (
		summary: RuntimeTaskSessionSummary,
		previousSummary: RuntimeTaskSessionSummary | null,
	) => void;
	onExit: (code: number | null) => void;
	onSocketPairReplaced: (reason: ReconnectReason) => void;
	ensureVisible: () => void;
	revealTerminal: () => Promise<boolean>;
	invalidateResize: () => void;
	requestResize: () => void;
	getVisibleContainer: () => HTMLDivElement | null;
	getStageContainer: () => HTMLDivElement | null;
	hasRenderedContent: () => boolean;
	isDisposed: () => boolean;
}

export class TerminalSessionHandle {
	private readonly subscribers = new Set<PersistentTerminalSubscriber>();
	private readonly sockets: SlotSocketManager;
	private taskId: string | null = null;
	private projectId: string | null = null;
	private taskCreatedAt: number | undefined;
	private latestSummary: RuntimeTaskSessionSummary | null = null;
	private summaryConnectionVersion = -1;
	private lastError: string | null = null;
	private contentPending = false;
	private connectTimestamp: number | null = null;
	private restoreRequestTimestamp: number | null = null;
	private connectionReadyFallbackTimer: ReturnType<typeof setTimeout> | null = null;
	private connectionVersion = 0;

	constructor(
		private readonly slotId: number,
		private readonly callbacks: TerminalSessionHandleCallbacks,
	) {
		this.sockets = new SlotSocketManager(this.slotId, generateTerminalClientId(), {
			enqueueWrite: (data, options) => {
				this.callbacks.enqueueWrite(data, options);
			},
			onRestore: async (snapshot, cols, rows) => {
				await this.handleRestore(snapshot, cols, rows);
			},
			onState: (payload) => {
				this.handleState(payload);
			},
			onExit: (code) => {
				this.handleExit(code);
			},
			onError: (message) => {
				this.callbacks.enqueueWrite(`\r\n[quarterdeck] ${message}\r\n`);
			},
			onIoOpen: () => {
				if (!this.sockets.connectionReady) {
					this.scheduleConnectionReadyFallback();
				} else {
					this.notifyInputSessionChange();
				}
			},
			onIoClose: () => {
				this.clearConnectionReadyFallback();
				this.connectionVersion++;
				this.notifyInputSessionChange();
			},
			onControlClose: () => {
				// Losing the state source ends scoped input readiness, not IO presentation.
				this.notifyInputSessionChange();
			},
			onConnectionReady: () => {
				this.notifyConnectionReady();
			},
			onLastError: (message) => {
				this.lastError = message;
				this.setContentPending(false);
				this.notifyLastError();
			},
			ensureVisible: () => {
				this.callbacks.ensureVisible();
			},
			invalidateResize: () => {
				this.callbacks.invalidateResize();
			},
			requestResize: () => {
				this.callbacks.requestResize();
			},
			getVisibleContainer: () => this.callbacks.getVisibleContainer(),
			getStageContainer: () => this.callbacks.getStageContainer(),
			isDisposed: () => this.callbacks.isDisposed(),
		});
	}

	get connectedTaskId(): string | null {
		return this.taskId;
	}

	get connectedProjectId(): string | null {
		return this.projectId;
	}

	get connectedTaskCreatedAt(): number | undefined {
		return this.taskCreatedAt;
	}

	get sessionState(): string | null {
		return this.latestSummary?.state ?? null;
	}

	get sessionAgentId(): RuntimeTaskSessionSummary["agentId"] | null {
		return this.latestSummary?.agentId ?? null;
	}

	beginImagePaste(): TerminalImagePasteWriter | null {
		const { taskId, projectId } = this;
		const sessionInstanceId = this.latestSummary?.sessionInstanceId;
		const container = this.callbacks.getVisibleContainer();
		if (!container || !taskId || !projectId || !sessionInstanceId || !this.sessionAgentId || !this.isIoOpen)
			return null;
		const generation = this.connectionGeneration;
		return async (images) => {
			if (
				this.callbacks.isDisposed() ||
				this.callbacks.getVisibleContainer() !== container ||
				generation !== this.connectionGeneration ||
				this.taskId !== taskId ||
				this.projectId !== projectId ||
				this.latestSummary?.sessionInstanceId !== sessionInstanceId ||
				!this.isIoOpen
			) {
				throw new Error("Terminal session changed during image paste.");
			}
			const result = await getRuntimeTrpcClient(projectId).runtime.sendTaskSessionInput.mutate({
				taskId,
				sessionInstanceId,
				images,
				intent: "write",
			});
			if (!result.ok) throw new Error("Image paste was not accepted.");
		};
	}

	get hasIoSocket(): boolean {
		return this.sockets.hasIoSocket;
	}

	get hasControlSocket(): boolean {
		return this.sockets.hasControlSocket;
	}

	get isIoOpen(): boolean {
		return this.sockets.isIoOpen;
	}

	get connectionReady(): boolean {
		return this.sockets.connectionReady;
	}

	get connectionGeneration(): number {
		return this.connectionVersion;
	}

	get restoreCompleted(): boolean {
		return this.sockets.restoreCompleted;
	}

	ensureConnected(): void {
		if (this.callbacks.isDisposed() || !this.taskId || !this.projectId) {
			return;
		}
		if (this.sockets.requiresReconnect) {
			// IO loss invalidates restore readiness. Keeping its old control peer
			// would leave a follow-up restore queued behind a handshake that ended
			// with the lost IO connection. Replace the pair to restore together.
			this.reconnect("socket_pair_disconnected");
			return;
		}
		this.connectSockets(this.taskId, this.projectId);
		if (!this.sockets.connectionReady) {
			this.scheduleConnectionReadyFallback();
		}
	}

	reconnect(reason: ReconnectReason): void {
		if (this.callbacks.isDisposed() || !this.taskId || !this.projectId) {
			return;
		}
		// Session-instance changes can leave a reused pooled slot with a control
		// socket that is open but restoreCompleted=false. Closing both sockets is
		// more reliable than requesting another restore on that stale control
		// channel.
		log.debug(`slot ${this.slotId} reconnecting terminal sockets`, {
			taskId: this.taskId,
			projectId: this.projectId,
			reason,
			hadIoSocket: this.sockets.hasIoSocket,
			hadControlSocket: this.sockets.hasControlSocket,
			wasIoOpen: this.sockets.isIoOpen,
			restoreCompleted: this.sockets.restoreCompleted,
		});
		this.clearConnectionReadyFallback();
		this.sockets.closeAll();
		this.sockets.resetConnectionState();
		this.connectionVersion++;
		if (reason === "project_relocated") {
			this.latestSummary = null;
			this.setContentPending(false);
		}
		// Only a new attempt can clear a failed pair's error. Neither peer's
		// open event proves that the other peer recovered.
		if (this.lastError !== null) {
			this.lastError = null;
			this.notifyLastError();
		}
		this.callbacks.onSocketPairReplaced(reason);
		this.notifyInputSessionChange();
		this.connectTimestamp = performance.now();
		this.restoreRequestTimestamp = null;
		this.connectSockets(this.taskId, this.projectId);
		this.scheduleConnectionReadyFallback();
	}

	private connectSockets(taskId: string, projectId: string): void {
		this.sockets.connectIo(taskId, projectId, this.taskCreatedAt);
		this.sockets.connectControl(taskId, projectId, this.taskCreatedAt);
	}

	connectToTask(taskId: string, projectId: string, taskCreatedAt?: number): void {
		if (this.callbacks.isDisposed()) {
			return;
		}
		if (this.taskId === taskId && this.projectId === projectId && this.taskCreatedAt === taskCreatedAt) {
			this.ensureConnected();
			return;
		}
		if (this.taskId) this.disconnectFromTask();
		this.taskId = taskId;
		this.projectId = projectId;
		this.taskCreatedAt = taskCreatedAt;
		this.connectTimestamp = performance.now();
		this.connectSockets(taskId, projectId);
		this.scheduleConnectionReadyFallback();
	}

	disconnectFromTask(): string | null {
		if (!this.taskId) {
			return null;
		}
		const previousTaskId = this.taskId;
		this.sockets.closeAll();
		this.sockets.resetConnectionState();
		this.connectionVersion++;
		this.latestSummary = null;
		this.notifyInputSessionChange();
		this.setContentPending(false);
		this.lastError = null;
		this.restoreRequestTimestamp = null;
		this.clearConnectionReadyFallback();
		this.taskId = null;
		this.projectId = null;
		this.taskCreatedAt = undefined;
		this.subscribers.clear();
		return previousTaskId;
	}

	subscribe(subscriber: PersistentTerminalSubscriber): () => void {
		this.subscribers.add(subscriber);
		subscriber.onContentPending?.(this.contentPending);
		subscriber.onLastError?.(this.lastError);
		if (this.latestSummary) {
			subscriber.onSummary?.(this.latestSummary);
		}
		if (this.sockets.connectionReady && this.taskId) {
			subscriber.onConnectionReady?.(this.taskId);
		}
		subscriber.onInputSessionChange?.(this.inputSession);
		return () => {
			this.subscribers.delete(subscriber);
		};
	}

	sendIo(data: string | Uint8Array): boolean {
		return this.sockets.sendIo(data);
	}

	sendControl(message: RuntimeTerminalWsClientMessage): boolean {
		return this.sockets.sendControl(message);
	}

	requestRestore(): void {
		if (this.callbacks.isDisposed()) {
			log.warn(`slot ${this.slotId} requestRestore skipped — terminal disposed`);
			return;
		}
		if (!this.taskId || !this.projectId) {
			return;
		}
		this.ensureConnected();
		this.restoreRequestTimestamp = performance.now();
		this.sockets.requestRestore();
	}

	async stop(): Promise<void> {
		if (!this.connectedTaskId || !this.connectedProjectId) {
			return;
		}
		this.sendControl({ type: "stop" });
		const trpcClient = getRuntimeTrpcClient(this.connectedProjectId);
		await trpcClient.runtime.stopTaskSession.mutate({ taskId: this.connectedTaskId });
	}

	dispose(): void {
		this.sockets.closeAll();
		this.connectionVersion++;
		this.notifyInputSessionChange();
		this.clearConnectionReadyFallback();
		this.subscribers.clear();
	}

	private clearConnectionReadyFallback(): void {
		if (this.connectionReadyFallbackTimer === null) {
			return;
		}
		clearTimeout(this.connectionReadyFallbackTimer);
		this.connectionReadyFallbackTimer = null;
	}

	private scheduleConnectionReadyFallback(): void {
		this.clearConnectionReadyFallback();
		const timer = setTimeout(() => {
			if (this.connectionReadyFallbackTimer !== timer) return;
			this.connectionReadyFallbackTimer = null;
			if (this.callbacks.isDisposed() || !this.taskId || this.sockets.connectionReady) {
				return;
			}
			if (!this.sockets.isIoOpen) {
				log.warn(`slot ${this.slotId} terminal still waiting for IO socket before becoming interactive`, {
					taskId: this.taskId,
					projectId: this.projectId,
					hasControlSocket: this.sockets.hasControlSocket,
				});
				return;
			}
			void this.completeConnectionReadyFallback();
		}, CONNECTION_READY_FALLBACK_MS);
		this.connectionReadyFallbackTimer = timer;
	}

	private async completeConnectionReadyFallback(): Promise<void> {
		if (this.callbacks.isDisposed() || !this.taskId || this.sockets.connectionReady) {
			return;
		}
		if (!this.sockets.isIoOpen) {
			return;
		}
		const taskId = this.taskId;
		const projectId = this.projectId;
		const generation = this.connectionGeneration;
		log.warn(`slot ${this.slotId} terminal restore readiness fallback`, {
			taskId,
			projectId,
			hasControlSocket: this.sockets.hasControlSocket,
		});
		// IO is open, so input can work even if the restore/control handshake
		// is late. Reveal after the local terminal has settled at the bottom;
		// do not request another restore here because a stale empty snapshot can
		// erase live Codex output.
		const presentationSettled = await this.callbacks.revealTerminal();
		if (!presentationSettled) {
			return;
		}
		if (
			this.callbacks.isDisposed() ||
			generation !== this.connectionGeneration ||
			this.taskId !== taskId ||
			this.projectId !== projectId ||
			this.sockets.connectionReady ||
			!this.sockets.isIoOpen
		) {
			return;
		}
		this.notifyConnectionReady();
	}

	private async handleRestore(
		snapshot: string,
		cols: number | null | undefined,
		rows: number | null | undefined,
	): Promise<void> {
		const startTime = performance.now();
		const generation = this.connectionGeneration;
		await this.callbacks.applyRestore(snapshot, cols, rows);
		if (this.connectionGeneration !== generation) return;
		this.resolveContentPending();
		log.debug(`[perf] slot ${this.slotId} restore applied`, {
			elapsedMs: (performance.now() - startTime).toFixed(1),
			snapshotLength: snapshot.length,
		});
		if (this.restoreRequestTimestamp !== null) {
			log.debug(`[perf] slot ${this.slotId} restore round-trip`, {
				elapsedMs: (performance.now() - this.restoreRequestTimestamp).toFixed(1),
			});
			this.restoreRequestTimestamp = null;
		}
	}

	private handleState(payload: RuntimeTerminalWsServerMessage & { type: "state" }): void {
		const previousSummary = this.latestSummary;
		const firstSummaryOnConnection = this.summaryConnectionVersion !== this.connectionGeneration;
		this.latestSummary = payload.summary;
		// A state change can synchronously replace the sockets below. Preserve the
		// source generation so the replacement must observe its own live summary.
		this.summaryConnectionVersion = this.connectionGeneration;
		if (!payload.summary.agentId || payload.summary.pid === null) {
			this.setContentPending(false);
		} else if (
			firstSummaryOnConnection ||
			!previousSummary ||
			previousSummary.startedAt !== payload.summary.startedAt ||
			previousSummary.pid !== payload.summary.pid
		) {
			this.setContentPending(!this.callbacks.hasRenderedContent());
		}
		this.callbacks.onSummaryStateChange(payload.summary, previousSummary);
		for (const subscriber of this.subscribers) {
			subscriber.onSummary?.(payload.summary);
		}
		this.notifyInputSessionChange();
	}

	private get inputSession(): RuntimeTaskSessionSummary | null {
		return this.summaryConnectionVersion === this.connectionGeneration &&
			this.sockets.connectionReady &&
			this.sockets.isIoOpen &&
			this.sockets.isControlOpen &&
			this.latestSummary?.pid != null
			? this.latestSummary
			: null;
	}

	private notifyInputSessionChange(): void {
		const summary = this.inputSession;
		for (const subscriber of this.subscribers) subscriber.onInputSessionChange?.(summary);
	}

	private handleExit(code: number | null): void {
		this.summaryConnectionVersion = -1;
		this.notifyInputSessionChange();
		if (!this.taskId) return;
		this.setContentPending(false);
		this.callbacks.onExit(code);
		if (!this.taskId) {
			return;
		}
		if (this.latestSummary?.agentId != null) {
			return;
		}
		const taskId = this.taskId;
		for (const subscriber of this.subscribers) {
			subscriber.onExit?.(taskId, code);
		}
	}

	private notifyLastError(): void {
		for (const subscriber of this.subscribers) {
			subscriber.onLastError?.(this.lastError);
		}
	}

	publishOutputText(text: string): void {
		this.resolveContentPending();
		for (const subscriber of this.subscribers) {
			subscriber.onOutputText?.(text);
		}
	}

	/** A local reset needs replacement content, independently of input readiness. */
	notifyContentReset(): void {
		this.setContentPending(Boolean(this.latestSummary?.agentId && this.latestSummary.pid !== null));
	}

	private resolveContentPending(): void {
		if (this.contentPending && this.callbacks.hasRenderedContent()) {
			this.setContentPending(false);
		}
	}

	private setContentPending(pending: boolean): void {
		if (this.contentPending === pending || (pending && this.lastError !== null)) return;
		this.contentPending = pending;
		for (const subscriber of this.subscribers) subscriber.onContentPending?.(pending);
	}

	private notifyConnectionReady(): void {
		if (!this.taskId || !this.sockets.isIoOpen) {
			return;
		}
		this.clearConnectionReadyFallback();
		this.sockets.connectionReady = true;
		if (this.connectTimestamp !== null) {
			log.debug(`[perf] slot ${this.slotId} connect-to-ready`, {
				elapsedMs: (performance.now() - this.connectTimestamp).toFixed(1),
			});
			this.connectTimestamp = null;
		}
		const taskId = this.taskId;
		for (const subscriber of this.subscribers) {
			subscriber.onConnectionReady?.(taskId);
		}
		this.notifyInputSessionChange();
	}

	notifyInteractiveShown(showTimestamp: number | null): void {
		if (showTimestamp === null) {
			return;
		}
		log.debug(`[perf] slot ${this.slotId} show-to-interactive`, {
			elapsedMs: (performance.now() - showTimestamp).toFixed(1),
		});
	}

	notifyConnectionReadyAfterRestore(showTimestamp: number | null): void {
		this.notifyInteractiveShown(showTimestamp);
		if (!this.sockets.connectionReady) {
			this.notifyConnectionReady();
		}
	}
}
