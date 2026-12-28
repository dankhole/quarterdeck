import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { Socket } from "node:net";

import type { RawData, WebSocket } from "ws";
import { WebSocketServer } from "ws";

import {
	getQuarterdeckRuntimeOrigin,
	isRuntimeManualTerminalTaskId,
	parseRuntimeTaskWorkspaceTerminalId,
	RUNTIME_DETAIL_TERMINAL_TASK_PREFIX,
	RUNTIME_HOME_TERMINAL_TASK_ID,
} from "../core";
import type { RuntimeDiagnostics } from "../diagnostics";
import { handleSocketUpgrade } from "../server/middleware";
import { toBrowserTaskSessionSummary } from "../server/runtime-state-messages";
import { createTaskWorkspaceTerminalView } from "./task-workspace-terminal-view";
import type { TerminalInputWriter, TerminalSessionService } from "./terminal-session-service";
import { createTerminalWsIoOutputState } from "./terminal-ws-backpressure-policy";
import { TerminalWsConnectionRegistry, type TerminalWsDiagnosticSnapshot } from "./terminal-ws-connection-registry";
import { ensureTerminalWsOutputListener } from "./terminal-ws-output-fanout";
import {
	buildConnectionKey,
	getTerminalClientId,
	parseTerminalControlMessage,
	rawDataToBuffer,
	sendControlMessage,
	type TerminalWebSocketConnectionContext,
	type UpgradeRequest,
} from "./terminal-ws-protocol";
import { TerminalWsRestoreCoordinator } from "./terminal-ws-restore-coordinator";

export interface CreateTerminalWebSocketBridgeRequest {
	server: Server;
	resolveTerminalManager: (projectId: string) => TerminalSessionService | null;
	assertManualTerminalAvailable?: (projectId: string, taskId: string) => Promise<void>;
	createTaskInputWriter?: (input: {
		projectId: string;
		taskId: string;
		taskCreatedAt?: number;
		terminalManager: TerminalSessionService;
	}) => TerminalInputWriter;
	stopTaskSession?: (input: {
		projectId: string;
		taskId: string;
		terminalManager: TerminalSessionService;
	}) => Promise<void>;
	shouldRecoverStaleSession?: (projectId: string, taskId: string) => boolean | Promise<boolean>;
	isTerminalIoWebSocketPath: (pathname: string) => boolean;
	isTerminalControlWebSocketPath: (pathname: string) => boolean;
	diagnostics?: RuntimeDiagnostics;
}

export interface TerminalWebSocketBridge {
	close: () => Promise<void>;
	getDiagnosticSnapshot: () => TerminalWsDiagnosticSnapshot;
}

export function createTerminalWebSocketBridge({
	server,
	resolveTerminalManager,
	assertManualTerminalAvailable,
	createTaskInputWriter,
	stopTaskSession,
	shouldRecoverStaleSession,
	isTerminalIoWebSocketPath,
	isTerminalControlWebSocketPath,
	diagnostics,
}: CreateTerminalWebSocketBridgeRequest): TerminalWebSocketBridge {
	const activeSockets = new Set<Socket>();
	const recoverStaleSessionIfAllowed = (
		projectId: string,
		taskId: string,
		terminalManager: TerminalSessionService,
	): void => {
		void Promise.resolve(shouldRecoverStaleSession?.(projectId, taskId) ?? true)
			.then((allowed) => {
				if (allowed) terminalManager.recoverStaleSession(taskId);
			})
			.catch(() => {
				// Ownership lookup failures must not fall back to a second writer.
			});
	};
	const registry = new TerminalWsConnectionRegistry();
	const restoreCoordinator = new TerminalWsRestoreCoordinator({
		onSnapshotSent: ({ taskId, clientId, connectionId, durationMs, snapshotBytes }) => {
			diagnostics?.recordEvent(
				"terminal.restore_sent",
				{ durationMs, snapshotBytes },
				{ taskId, clientId, connectionId: connectionId ?? undefined },
				{ essential: true },
			);
		},
		onSnapshotFailed: ({ taskId, clientId, connectionId, durationMs, errorClass }) => {
			diagnostics?.recordEvent(
				"terminal.restore_failed",
				{ durationMs, errorClass },
				{ taskId, clientId, connectionId: connectionId ?? undefined },
				{ level: "warn", essential: true },
			);
		},
	});
	const disposeDiagnosticProvider = diagnostics?.registerSnapshotProvider({
		name: "terminal_transport",
		capture: (scope) => registry.getDiagnosticSnapshot(scope),
	});
	server.on("connection", (socket: Socket) => {
		socket.setNoDelay(true);
		activeSockets.add(socket);
		socket.on("close", () => {
			activeSockets.delete(socket);
		});
	});

	const ioServer = new WebSocketServer({ noServer: true });
	const controlServer = new WebSocketServer({ noServer: true });

	server.on("upgrade", async (request, socket, head) => {
		try {
			(socket as Socket).setNoDelay(true);
			const upgradeRequest = request as UpgradeRequest;
			if (upgradeRequest.__quarterdeckUpgradeHandled) {
				return;
			}
			const url = new URL(request.url ?? "/", getQuarterdeckRuntimeOrigin());
			const pathname = url.pathname;
			const isIoRequest = isTerminalIoWebSocketPath(pathname);
			const isControlRequest = isTerminalControlWebSocketPath(pathname);
			if (!isIoRequest && !isControlRequest) {
				return;
			}
			if (!upgradeRequest.__quarterdeckUpgradeAdmitted && handleSocketUpgrade(request, socket).end) {
				upgradeRequest.__quarterdeckUpgradeHandled = true;
				return;
			}
			upgradeRequest.__quarterdeckUpgradeHandled = true;

			const taskId = url.searchParams.get("taskId")?.trim();
			const projectId = url.searchParams.get("projectId")?.trim();
			if (!taskId || !projectId) {
				socket.destroy();
				return;
			}
			const terminalManager = resolveTerminalManager(projectId);
			if (!terminalManager) {
				socket.destroy();
				return;
			}

			const workspace = parseRuntimeTaskWorkspaceTerminalId(taskId);
			const needsGeneration = workspace !== null || taskId.startsWith(RUNTIME_DETAIL_TERMINAL_TASK_PREFIX);
			if (isRuntimeManualTerminalTaskId(taskId)) {
				if (!needsGeneration && taskId !== RUNTIME_HOME_TERMINAL_TASK_ID) {
					socket.destroy();
					return;
				}
				await assertManualTerminalAvailable?.(projectId, taskId);
				if (socket.destroyed || resolveTerminalManager(projectId) !== terminalManager) {
					socket.destroy();
					return;
				}
			}
			const generationParam = url.searchParams.get("taskCreatedAt");
			const taskCreatedAt = needsGeneration && generationParam?.trim() ? Number(generationParam) : undefined;
			if (needsGeneration && (taskCreatedAt === undefined || !Number.isFinite(taskCreatedAt) || taskCreatedAt < 0)) {
				socket.destroy();
				return;
			}
			if (
				taskCreatedAt !== undefined &&
				!createTaskWorkspaceTerminalView(terminalManager, taskId, taskCreatedAt, !workspace)
			) {
				socket.destroy();
				return;
			}
			const targetServer = isIoRequest ? ioServer : controlServer;
			const clientId = getTerminalClientId(url);
			targetServer.handleUpgrade(request, socket, head, (ws: WebSocket) => {
				targetServer.emit("connection", ws, { taskId, projectId, clientId, taskCreatedAt, terminalManager });
			});
		} catch {
			socket.destroy();
		}
	});

	function getConnectionView(context: TerminalWebSocketConnectionContext) {
		const { taskCreatedAt, taskId, terminalManager } = context;
		return taskCreatedAt === undefined
			? terminalManager
			: createTaskWorkspaceTerminalView(
					terminalManager,
					taskId,
					taskCreatedAt,
					!parseRuntimeTaskWorkspaceTerminalId(taskId),
				);
	}

	ioServer.on("connection", (ws: WebSocket, rawContext: unknown) => {
		const context = rawContext as TerminalWebSocketConnectionContext;
		const { taskId, projectId, clientId, taskCreatedAt } = context;
		const terminalManager = getConnectionView(context);
		if (!terminalManager) return void ws.close(1008, "Task generation changed.");
		const connectionKey = buildConnectionKey(
			projectId,
			taskCreatedAt === undefined ? taskId : `${taskId}\0${taskCreatedAt}`,
		);
		const connectionId = randomUUID();
		recoverStaleSessionIfAllowed(projectId, taskId, terminalManager);
		const { streamState, viewerState } = registry.getOrCreateViewer(connectionKey, clientId);
		const inputWriter = createTaskInputWriter?.({
			projectId,
			taskId,
			taskCreatedAt,
			terminalManager: context.terminalManager,
		});
		let detached = false;
		const detachIo = () => {
			if (detached) return;
			detached = true;
			inputWriter?.dispose();
			if (viewerState.ioSocket !== ws) return;
			registry.detachIoSocket(connectionKey, viewerState, ws);
			restoreCoordinator.onIoSocketDisconnected(viewerState);
		};
		let pausedControl: WebSocket | null = null;
		const ioState = createTerminalWsIoOutputState({
			ws,
			streamState,
			clientId,
			taskId,
			terminalManager,
			onStalled: () => {
				if (viewerState.ioSocket !== ws || viewerState.ioState !== ioState) return;
				// Retire before close: the handshake itself may be blocked on a full
				// transport. A newer control may already be restoring its replacement.
				const control = pausedControl === viewerState.controlSocket ? pausedControl : null;
				if (control) registry.detachControlSocket(connectionKey, viewerState, control);
				detachIo();
				const reason = "Terminal output stalled; reconnect to resynchronize.";
				ws.close(1013, reason);
				control?.close(1013, reason);
			},
			onBackpressureChanged: (paused, metrics) => {
				pausedControl = paused ? viewerState.controlSocket : null;
				diagnostics?.recordEvent(
					paused ? "terminal.backpressure_entered" : "terminal.backpressure_cleared",
					metrics,
					{ projectId, taskId, clientId, connectionId },
					{ essential: true },
				);
			},
		});
		const previousIoSocket = registry.replaceIoConnection(viewerState, ws, ioState, connectionId);
		diagnostics?.recordEvent(
			"terminal.io_connected",
			{},
			{ projectId, taskId, clientId, connectionId },
			{
				essential: true,
			},
		);
		restoreCoordinator.onIoSocketConnected(viewerState);
		ensureTerminalWsOutputListener({ streamState, taskId, terminalManager, restoreCoordinator });
		if (previousIoSocket && previousIoSocket !== ws) {
			previousIoSocket.close(1000, "Replaced by newer terminal stream.");
		}

		ws.on("message", (rawMessage: RawData) => {
			if (detached || viewerState.ioSocket !== ws) return;
			viewerState.lastProtocolActivityAt = Date.now();
			void (async () => {
				try {
					const data = rawDataToBuffer(rawMessage);
					const summary = inputWriter ? await inputWriter.write(data) : terminalManager.writeInput(taskId, data);
					if (!summary) ws.close(1011, "Task session is not running.");
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					ws.close(1011, message);
				}
			})();
		});

		ws.on("close", () => {
			detachIo();
			diagnostics?.recordEvent(
				"terminal.io_disconnected",
				{},
				{ projectId, taskId, clientId, connectionId },
				{
					essential: true,
				},
			);
		});
	});

	controlServer.on("connection", (ws: WebSocket, rawContext: unknown) => {
		const context = rawContext as TerminalWebSocketConnectionContext;
		const { taskId, projectId, clientId, taskCreatedAt } = context;
		const terminalManager = getConnectionView(context);
		if (!terminalManager) return void ws.close(1008, "Task generation changed.");
		const connectionKey = buildConnectionKey(
			projectId,
			taskCreatedAt === undefined ? taskId : `${taskId}\0${taskCreatedAt}`,
		);
		const connectionId = randomUUID();
		recoverStaleSessionIfAllowed(projectId, taskId, terminalManager);
		const { streamState, viewerState } = registry.getOrCreateViewer(connectionKey, clientId);
		// If this client is replacing an in-flight control socket, drop the old
		// socket's deferred restore timer before we transfer connection ownership.
		restoreCoordinator.clearDeferredSnapshot(viewerState);
		const previousControlSocket = registry.replaceControlConnection(viewerState, ws, connectionId);
		diagnostics?.recordEvent(
			"terminal.control_connected",
			{},
			{ projectId, taskId, clientId, connectionId },
			{
				essential: true,
			},
		);
		ensureTerminalWsOutputListener({ streamState, taskId, terminalManager, restoreCoordinator });
		registry.replaceControlListener(
			viewerState,
			terminalManager.attach(taskId, {
				onState: (summary) => {
					sendControlMessage(ws, {
						type: "state",
						summary: toBrowserTaskSessionSummary(summary),
					});
				},
				onExit: (code) => {
					sendControlMessage(ws, {
						type: "exit",
						code,
					});
				},
			}),
		);
		if (previousControlSocket && previousControlSocket !== ws) {
			previousControlSocket.close(1000, "Replaced by newer terminal control connection.");
		}
		restoreCoordinator.beginInitialRestore({ viewerState, ws, terminalManager, taskId });
		diagnostics?.recordEvent(
			"terminal.restore_started",
			{ reason: "initial" },
			{
				projectId,
				taskId,
				clientId,
				connectionId,
			},
			{ essential: true },
		);

		ws.on("message", (rawMessage: RawData) => {
			if (viewerState.controlSocket !== ws) return;
			viewerState.lastProtocolActivityAt = Date.now();
			const message = parseTerminalControlMessage(rawMessage);
			if (!message) {
				diagnostics?.recordEvent(
					"terminal.protocol_message_rejected",
					{},
					{ projectId, taskId, clientId, connectionId },
					{ level: "warn", essential: true },
				);
				sendControlMessage(ws, {
					type: "error",
					message: "Invalid terminal control payload.",
				});
				return;
			}

			if (message.type === "resize") {
				restoreCoordinator.handleResize({
					viewerState,
					ws,
					terminalManager,
					taskId,
					cols: message.cols,
					rows: message.rows,
					pixelWidth: message.pixelWidth,
					pixelHeight: message.pixelHeight,
					force: message.force,
				});
				if (message.force) {
					diagnostics?.recordEvent(
						"terminal.resize_applied",
						{ cols: message.cols, rows: message.rows, forced: true },
						{ projectId, taskId, clientId, connectionId },
						{ essential: false },
					);
				}
				return;
			}

			if (message.type === "stop") {
				if (taskCreatedAt !== undefined || parseRuntimeTaskWorkspaceTerminalId(taskId)) {
					sendControlMessage(ws, {
						type: "error",
						message: "Stop this workspace terminal by its exact session instance.",
					});
					return;
				}
				if (stopTaskSession) {
					void stopTaskSession({ projectId, taskId, terminalManager }).catch((error) => {
						ws.close(1011, error instanceof Error ? error.message : String(error));
					});
				} else {
					terminalManager.stopTaskSession(taskId);
				}
				return;
			}

			if (message.type === "output_ack") {
				viewerState.ioState?.acknowledgeOutput(message.bytes);
				return;
			}

			if (message.type === "request_restore") {
				diagnostics?.recordEvent(
					"terminal.restore_requested",
					{},
					{ projectId, taskId, clientId, connectionId },
					{
						essential: true,
					},
				);
				restoreCoordinator.requestRestore({ viewerState, ws, terminalManager, taskId });
				diagnostics?.recordEvent(
					"terminal.restore_started",
					{ reason: "requested" },
					{
						projectId,
						taskId,
						clientId,
						connectionId,
					},
					{ essential: true },
				);
				return;
			}

			if (message.type === "restore_complete") {
				restoreCoordinator.completeRestore(viewerState, ws);
				diagnostics?.recordEvent(
					"terminal.restore_completed",
					{},
					{ projectId, taskId, clientId, connectionId },
					{
						essential: true,
					},
				);
			}
		});

		ws.on("close", () => {
			restoreCoordinator.clearDeferredSnapshot(viewerState, ws);
			registry.detachControlSocket(connectionKey, viewerState, ws);
			diagnostics?.recordEvent(
				"terminal.control_disconnected",
				{},
				{
					projectId,
					taskId,
					clientId,
					connectionId,
				},
				{ essential: true },
			);
		});
	});

	return {
		getDiagnosticSnapshot: () => registry.getDiagnosticSnapshot(),
		close: async () => {
			disposeDiagnosticProvider?.();
			for (const client of ioServer.clients) {
				try {
					client.terminate();
				} catch {
					// Ignore websocket termination errors during shutdown.
				}
			}
			for (const client of controlServer.clients) {
				try {
					client.terminate();
				} catch {
					// Ignore websocket termination errors during shutdown.
				}
			}
			await new Promise<void>((resolveCloseWebSockets) => {
				ioServer.close(() => {
					controlServer.close(() => {
						resolveCloseWebSockets();
					});
				});
			});
			for (const socket of activeSockets) {
				try {
					socket.destroy();
				} catch {
					// Ignore socket destroy errors during shutdown.
				}
			}
		},
	};
}
