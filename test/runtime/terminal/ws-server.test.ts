import { EventEmitter, once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RawData } from "ws";
import { WebSocket } from "ws";

import {
	getQuarterdeckRuntimePort,
	getRuntimeDetailTerminalTaskId,
	type RuntimeTaskSessionSummary,
	type RuntimeTerminalWsClientMessage,
	type RuntimeTerminalWsServerMessage,
	setQuarterdeckRuntimePort,
} from "../../../src/core";
import type { TerminalRestoreSnapshot, TerminalSessionListener, TerminalSessionService } from "../../../src/terminal";
import { createTerminalWebSocketBridge, type TerminalWebSocketBridge } from "../../../src/terminal";
import type { TerminalOutputCursor } from "../../../src/terminal/terminal-state-mirror";
import { OUTPUT_STALL_TIMEOUT_MS } from "../../../src/terminal/terminal-ws-backpressure-policy";
import { createTestTaskSessionSummary } from "../../utilities/task-session-factory";

const TASK_ID = "task-1";
const PROJECT_ID = "project-1";

function createSummary(taskId = TASK_ID): RuntimeTaskSessionSummary {
	return createTestTaskSessionSummary({
		taskId,
		state: "running",
		agentId: "codex",
		sessionLaunchPath: "/tmp/worktree",
		pid: 1234,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
	});
}

function rawDataToBuffer(data: RawData): Buffer {
	if (typeof data === "string") {
		return Buffer.from(data, "utf8");
	}
	if (Buffer.isBuffer(data)) {
		return data;
	}
	if (Array.isArray(data)) {
		return Buffer.concat(data.map((part) => rawDataToBuffer(part)));
	}
	return Buffer.from(data);
}

class FakeTerminalManager implements TerminalSessionService {
	private readonly listenersByTaskId = new Map<string, Set<TerminalSessionListener>>();
	readonly eventLog: string[] = [];
	getTaskCreatedAt = vi.fn((_taskId: string): number | undefined => undefined);
	private outputSequence = 0;

	attach(taskId: string, listener: TerminalSessionListener): (() => void) | null {
		const listeners = this.listenersByTaskId.get(taskId) ?? new Set<TerminalSessionListener>();
		this.listenersByTaskId.set(taskId, listeners);
		listeners.add(listener);
		listener.onState?.(createSummary(taskId));
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0) {
				this.listenersByTaskId.delete(taskId);
			}
		};
	}

	getRestoreSnapshot = vi.fn(async (): Promise<TerminalRestoreSnapshot> => {
		this.eventLog.push("snapshot");
		return {
			snapshot: "",
			cols: 80,
			rows: 24,
			outputCursor: { streamId: "fake-terminal", sequence: this.outputSequence },
		};
	});
	recoverStaleSession = vi.fn((taskId: string) => {
		this.eventLog.push(`recover:${taskId}`);
		return createSummary(taskId);
	});
	writeInput = vi.fn(() => createSummary());
	resize = vi.fn((taskId: string, cols: number, rows: number) => {
		this.eventLog.push(`resize:${taskId}:${cols}x${rows}`);
		return true;
	});
	pauseOutput = vi.fn(() => true);
	resumeOutput = vi.fn(() => true);
	stopTaskSession = vi.fn(() => createSummary());

	emitOutput(taskId: string, data: string): TerminalOutputCursor {
		const outputCursor = { streamId: "fake-terminal", sequence: ++this.outputSequence };
		this.broadcastOutput(taskId, data, outputCursor);
		return outputCursor;
	}

	broadcastOutput(taskId: string, data: string, outputCursor: TerminalOutputCursor): void {
		for (const listener of this.listenersByTaskId.get(taskId) ?? []) {
			listener.onOutput?.(Buffer.from(data, "utf8"), outputCursor);
		}
	}

	getOutputListenerCount(taskId: string): number {
		return [...(this.listenersByTaskId.get(taskId) ?? [])].filter((listener) => listener.onOutput).length;
	}
}

interface QueuedWebSocket {
	socket: WebSocket;
	queue: RawData[];
	events: EventEmitter;
}

async function openQueuedWebSocket(url: string): Promise<QueuedWebSocket> {
	const socket = new WebSocket(url);
	const queue: RawData[] = [];
	const events = new EventEmitter();
	socket.on("message", (message) => {
		queue.push(message);
		events.emit("message");
	});
	await new Promise<void>((resolve, reject) => {
		const timeoutId = setTimeout(() => reject(new Error(`Timed out connecting websocket: ${url}`)), 2_000);
		socket.once("open", () => {
			clearTimeout(timeoutId);
			resolve();
		});
		socket.once("error", (error) => {
			clearTimeout(timeoutId);
			reject(error);
		});
	});
	return { socket, queue, events };
}

async function waitForControlMessage(
	queuedSocket: QueuedWebSocket,
	predicate: (message: RuntimeTerminalWsServerMessage) => boolean,
	timeoutMs = 2_000,
): Promise<RuntimeTerminalWsServerMessage> {
	return await new Promise((resolve, reject) => {
		const tryResolve = () => {
			const index = queuedSocket.queue.findIndex((rawData) => {
				const message = JSON.parse(rawDataToBuffer(rawData).toString("utf8")) as RuntimeTerminalWsServerMessage;
				return predicate(message);
			});
			if (index < 0) {
				return;
			}
			const [rawData] = queuedSocket.queue.splice(index, 1);
			clearTimeout(timeoutId);
			queuedSocket.events.removeListener("message", tryResolve);
			resolve(JSON.parse(rawDataToBuffer(rawData).toString("utf8")) as RuntimeTerminalWsServerMessage);
		};
		const timeoutId = setTimeout(() => {
			queuedSocket.events.removeListener("message", tryResolve);
			reject(new Error("Timed out waiting for terminal control message."));
		}, timeoutMs);
		queuedSocket.events.on("message", tryResolve);
		tryResolve();
		queuedSocket.socket.once("error", (error) => {
			clearTimeout(timeoutId);
			queuedSocket.events.removeListener("message", tryResolve);
			reject(error);
		});
	});
}

async function waitForIoMessage(queuedSocket: QueuedWebSocket, timeoutMs = 2_000): Promise<Buffer> {
	return await new Promise((resolve, reject) => {
		const tryResolve = () => {
			const rawData = queuedSocket.queue.shift();
			if (!rawData) {
				return;
			}
			clearTimeout(timeoutId);
			queuedSocket.events.removeListener("message", tryResolve);
			resolve(rawDataToBuffer(rawData));
		};
		const timeoutId = setTimeout(() => {
			queuedSocket.events.removeListener("message", tryResolve);
			reject(new Error("Timed out waiting for terminal output."));
		}, timeoutMs);
		queuedSocket.events.on("message", tryResolve);
		tryResolve();
		queuedSocket.socket.once("error", (error) => {
			clearTimeout(timeoutId);
			queuedSocket.events.removeListener("message", tryResolve);
			reject(error);
		});
	});
}

async function expectNoQueuedMessage(queuedSocket: QueuedWebSocket, timeoutMs = 125): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const onMessage = () => {
			clearTimeout(timeoutId);
			queuedSocket.events.removeListener("message", onMessage);
			reject(new Error("Expected websocket to stay quiet."));
		};
		const timeoutId = setTimeout(() => {
			queuedSocket.events.removeListener("message", onMessage);
			resolve();
		}, timeoutMs);
		queuedSocket.events.on("message", onMessage);
	});
}

async function closeSocket(socket: WebSocket): Promise<void> {
	if (socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) {
		return;
	}
	socket.close();
	await once(socket, "close");
}

async function waitForAssertion(assertion: () => void, timeoutMs = 250): Promise<void> {
	const startedAt = Date.now();
	let lastError: unknown = null;
	while (Date.now() - startedAt < timeoutMs) {
		try {
			assertion();
			return;
		} catch (error) {
			lastError = error;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}
	if (lastError) {
		throw lastError;
	}
	assertion();
}

describe("createTerminalWebSocketBridge", () => {
	let server: Server;
	let bridge: TerminalWebSocketBridge;
	let terminalManager: FakeTerminalManager;
	let inputWriters: { write: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }[];
	let shouldRecoverStaleSession: ((projectId: string, taskId: string) => boolean | Promise<boolean>) | undefined;
	let assertManualTerminalAvailable: ((projectId: string, taskId: string) => Promise<void>) | undefined;
	let runtimeUrl: string;
	let originalRuntimePort: number;

	beforeEach(async () => {
		originalRuntimePort = getQuarterdeckRuntimePort();
		terminalManager = new FakeTerminalManager();
		inputWriters = [];
		shouldRecoverStaleSession = undefined;
		assertManualTerminalAvailable = undefined;
		server = createServer((_request, response) => {
			response.writeHead(404);
			response.end();
		});
		bridge = createTerminalWebSocketBridge({
			server,
			resolveTerminalManager: (projectId) => (projectId === PROJECT_ID ? terminalManager : null),
			assertManualTerminalAvailable: async (projectId, taskId) =>
				await assertManualTerminalAvailable?.(projectId, taskId),
			createTaskInputWriter: () => {
				const writer = { write: vi.fn(async () => createSummary()), dispose: vi.fn() };
				inputWriters.push(writer);
				return writer;
			},
			shouldRecoverStaleSession: (projectId, taskId) => shouldRecoverStaleSession?.(projectId, taskId) ?? true,
			isTerminalIoWebSocketPath: (pathname) => pathname === "/api/terminal/io",
			isTerminalControlWebSocketPath: (pathname) => pathname === "/api/terminal/control",
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address() as AddressInfo | null;
		if (!address) {
			throw new Error("Expected websocket server address.");
		}
		setQuarterdeckRuntimePort(address.port);
		runtimeUrl = `ws://127.0.0.1:${address.port}`;
	});

	afterEach(async () => {
		setQuarterdeckRuntimePort(originalRuntimePort);
		await bridge.close();
		vi.useRealTimers();
		await new Promise<void>((resolve, reject) => {
			server.close((error) => {
				if (error) {
					reject(error);
					return;
				}
				resolve();
			});
		});
	});

	it.each(["io", "control"])("requires current task generation for a default workspace %s socket", async (lane) => {
		const detailId = getRuntimeDetailTerminalTaskId(TASK_ID);
		terminalManager.getTaskCreatedAt.mockImplementation((id) => (id === detailId ? 17 : undefined));
		const url = `${runtimeUrl}/api/terminal/${lane}?taskId=${detailId}&projectId=${PROJECT_ID}`;
		await expect(openQueuedWebSocket(url)).rejects.toThrow("socket hang up");
		await expect(openQueuedWebSocket(`${url}&taskCreatedAt=16`)).rejects.toThrow("socket hang up");
		const admitted = await openQueuedWebSocket(`${url}&taskCreatedAt=17`);
		await closeSocket(admitted.socket);
	});

	it.each(["io", "control"])("does not attach a manual %s viewer over an existing reserved card", async (lane) => {
		const detailId = getRuntimeDetailTerminalTaskId(TASK_ID);
		terminalManager.getTaskCreatedAt.mockReturnValue(17);
		assertManualTerminalAvailable = vi.fn(async () => {
			throw new Error("Reserved card already exists.");
		});
		const url = `${runtimeUrl}/api/terminal/${lane}?taskId=${detailId}&projectId=${PROJECT_ID}&taskCreatedAt=17`;
		await expect(openQueuedWebSocket(url)).rejects.toThrow("socket hang up");
		expect(assertManualTerminalAvailable).toHaveBeenCalledExactlyOnceWith(PROJECT_ID, detailId);
		expect(inputWriters).toEqual([]);
	});

	it("uses one writer per IO connection and disposes it on replacement and disconnect", async () => {
		const url = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=input-viewer`;
		const first = await openQueuedWebSocket(url);
		first.socket.send("a");
		first.socket.send("b");
		await waitForAssertion(() => expect(inputWriters[0]?.write).toHaveBeenCalledTimes(2));
		expect(inputWriters).toHaveLength(1);
		expect(inputWriters[0]?.write).toHaveBeenNthCalledWith(1, Buffer.from("a"));
		expect(terminalManager.writeInput).not.toHaveBeenCalled();
		const second = await openQueuedWebSocket(url);
		await waitForAssertion(() => expect(inputWriters[0]?.dispose).toHaveBeenCalledTimes(1));
		expect(inputWriters).toHaveLength(2);
		second.socket.send("c");
		await waitForAssertion(() => expect(inputWriters[1]?.write).toHaveBeenCalledWith(Buffer.from("c")));
		await closeSocket(second.socket);
		await waitForAssertion(() => expect(inputWriters[1]?.dispose).toHaveBeenCalledTimes(1));
	});

	it("broadcasts one PTY session to multiple viewers", async () => {
		const ioUrlA = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-a`;
		const controlUrlA = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-a`;
		const ioUrlB = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-b`;
		const controlUrlB = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-b`;

		const ioSocketA = await openQueuedWebSocket(ioUrlA);
		const controlSocketA = await openQueuedWebSocket(controlUrlA);
		const ioSocketB = await openQueuedWebSocket(ioUrlB);
		const controlSocketB = await openQueuedWebSocket(controlUrlB);

		await waitForControlMessage(controlSocketA, (message) => message.type === "restore");
		await waitForControlMessage(controlSocketB, (message) => message.type === "restore");
		controlSocketA.socket.send(JSON.stringify({ type: "restore_complete" }));
		controlSocketB.socket.send(JSON.stringify({ type: "restore_complete" }));

		terminalManager.emitOutput(TASK_ID, "hello");

		await expect(waitForIoMessage(ioSocketA)).resolves.toEqual(Buffer.from("hello", "utf8"));
		await expect(waitForIoMessage(ioSocketB)).resolves.toEqual(Buffer.from("hello", "utf8"));

		await closeSocket(ioSocketA.socket);
		await closeSocket(controlSocketA.socket);

		terminalManager.emitOutput(TASK_ID, "world");

		await expect(waitForIoMessage(ioSocketB)).resolves.toEqual(Buffer.from("world", "utf8"));

		await closeSocket(ioSocketB.socket);
		await closeSocket(controlSocketB.socket);
	});

	it("fails closed when durable execution ownership blocks stale PTY recovery", async () => {
		shouldRecoverStaleSession = vi.fn(async () => false);
		const ioSocket = await openQueuedWebSocket(
			`${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-blocked`,
		);
		const controlSocket = await openQueuedWebSocket(
			`${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-blocked`,
		);
		await waitForControlMessage(controlSocket, (message) => message.type === "restore");
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(shouldRecoverStaleSession).toHaveBeenCalled();
		expect(terminalManager.recoverStaleSession).not.toHaveBeenCalled();
		await closeSocket(ioSocket.socket);
		await closeSocket(controlSocket.socket);
	});

	it("requests the initial restore snapshot after the first resize when one arrives promptly", async () => {
		const controlUrl = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-a`;
		const controlSocket = await openQueuedWebSocket(controlUrl);

		controlSocket.socket.send(
			JSON.stringify({
				type: "resize",
				cols: 132,
				rows: 41,
				pixelWidth: 1320,
				pixelHeight: 820,
				force: true,
			}),
		);

		await waitForControlMessage(controlSocket, (message) => message.type === "restore");

		expect(terminalManager.resize).toHaveBeenCalledWith(TASK_ID, 132, 41, 1320, 820, true);
		expect(terminalManager.getRestoreSnapshot).toHaveBeenCalledTimes(1);
		expect(terminalManager.eventLog).toContain(`recover:${TASK_ID}`);
		expect(terminalManager.eventLog.indexOf(`resize:${TASK_ID}:132x41`)).toBeLessThan(
			terminalManager.eventLog.indexOf("snapshot"),
		);

		await closeSocket(controlSocket.socket);
	});

	it("still sends the initial restore snapshot after the timeout when no resize arrives", async () => {
		const controlUrl = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-a`;
		const controlSocket = await openQueuedWebSocket(controlUrl);

		await waitForControlMessage(controlSocket, (message) => message.type === "restore");

		expect(terminalManager.resize).not.toHaveBeenCalled();
		expect(terminalManager.getRestoreSnapshot).toHaveBeenCalledTimes(1);

		await closeSocket(controlSocket.socket);
	});

	it("buffers live output during restore and flushes it after restore_complete", async () => {
		const ioUrl = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-a`;
		const controlUrl = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-a`;
		const ioSocket = await openQueuedWebSocket(ioUrl);
		const controlSocket = await openQueuedWebSocket(controlUrl);

		await waitForControlMessage(controlSocket, (message) => message.type === "restore");
		terminalManager.emitOutput(TASK_ID, "buffered-before-restore");

		await expectNoQueuedMessage(ioSocket);

		controlSocket.socket.send(JSON.stringify({ type: "restore_complete" }));
		await expect(waitForIoMessage(ioSocket)).resolves.toEqual(Buffer.from("buffered-before-restore", "utf8"));

		await closeSocket(ioSocket.socket);
		await closeSocket(controlSocket.socket);
	});

	it("filters snapshot-covered output before capture and after ack without changing the wire", async () => {
		const ioSocket = await openQueuedWebSocket(
			`${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-dedup`,
		);
		const controlSocket = await openQueuedWebSocket(
			`${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-dedup`,
		);
		const coveredCursor = terminalManager.emitOutput(TASK_ID, "covered");
		const restore = await waitForControlMessage(controlSocket, (message) => message.type === "restore");
		expect(Object.keys(restore).sort()).toEqual(["cols", "rows", "snapshot", "type"]);
		terminalManager.emitOutput(TASK_ID, "live-a");
		terminalManager.emitOutput(TASK_ID, "live-b");
		controlSocket.socket.send(JSON.stringify({ type: "restore_complete" }));
		await expect(waitForIoMessage(ioSocket)).resolves.toEqual(Buffer.from("live-a"));
		await expect(waitForIoMessage(ioSocket)).resolves.toEqual(Buffer.from("live-b"));

		// Render inspection may release an older chunk after restore and ack.
		terminalManager.broadcastOutput(TASK_ID, "covered", coveredCursor);
		terminalManager.emitOutput(TASK_ID, "tail");
		await expect(waitForIoMessage(ioSocket)).resolves.toEqual(Buffer.from("tail"));
		await expectNoQueuedMessage(ioSocket);
		expect(ioSocket.queue).toEqual([]);
		await closeSocket(ioSocket.socket);
		await closeSocket(controlSocket.socket);
	});

	it("waits for the preceding snapshot ack before sending an overlapping same-socket restore", async () => {
		const ioSocket = await openQueuedWebSocket(
			`${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-overlap`,
		);
		const controlSocket = await openQueuedWebSocket(
			`${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-overlap`,
		);
		await waitForControlMessage(controlSocket, (message) => message.type === "restore");
		controlSocket.socket.send(JSON.stringify({ type: "request_restore" }));
		controlSocket.socket.send(JSON.stringify({ type: "request_restore" }));
		await expectNoQueuedMessage(controlSocket);
		expect(terminalManager.getRestoreSnapshot).toHaveBeenCalledTimes(1);

		terminalManager.emitOutput(TASK_ID, "covered-next");
		controlSocket.socket.send(JSON.stringify({ type: "restore_complete" }));
		await waitForControlMessage(controlSocket, (message) => message.type === "restore");
		expect(terminalManager.getRestoreSnapshot).toHaveBeenCalledTimes(2);
		await expectNoQueuedMessage(ioSocket);
		terminalManager.emitOutput(TASK_ID, "after-next");
		controlSocket.socket.send(JSON.stringify({ type: "restore_complete" }));
		await expect(waitForIoMessage(ioSocket)).resolves.toEqual(Buffer.from("after-next"));
		await closeSocket(ioSocket.socket);
		await closeSocket(controlSocket.socket);
	});

	it("recaptures after a no-IO gap without accumulating its raw output", async () => {
		const ioUrl = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-a`;
		const controlUrl = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-a`;
		const ioSocket = await openQueuedWebSocket(ioUrl);
		const controlSocket = await openQueuedWebSocket(controlUrl);

		await waitForControlMessage(controlSocket, (message) => message.type === "restore");
		await closeSocket(ioSocket.socket);
		await new Promise((resolve) => setTimeout(resolve, 20));

		terminalManager.emitOutput(TASK_ID, "captured-after-gap");

		const replacementIoSocket = await openQueuedWebSocket(ioUrl);
		controlSocket.socket.send(JSON.stringify({ type: "restore_complete" }));
		await waitForControlMessage(controlSocket, (message) => message.type === "restore");
		expect(terminalManager.getRestoreSnapshot).toHaveBeenCalledTimes(2);
		await expectNoQueuedMessage(replacementIoSocket);
		controlSocket.socket.send(JSON.stringify({ type: "restore_complete" }));
		terminalManager.emitOutput(TASK_ID, "after-gap-recapture");
		await expect(waitForIoMessage(replacementIoSocket)).resolves.toEqual(Buffer.from("after-gap-recapture"));

		await closeSocket(replacementIoSocket.socket);
		await closeSocket(controlSocket.socket);
	});

	it("replaces io sockets for the same clientId without evicting the viewer", async () => {
		const ioUrl = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-a`;
		const controlUrl = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-a`;
		const firstIoSocket = await openQueuedWebSocket(ioUrl);
		const controlSocket = await openQueuedWebSocket(controlUrl);
		await waitForControlMessage(controlSocket, (message) => message.type === "restore");
		controlSocket.socket.send(JSON.stringify({ type: "restore_complete" }));

		const firstClose = once(firstIoSocket.socket, "close");
		const replacementIoSocket = await openQueuedWebSocket(ioUrl);
		await firstClose;

		terminalManager.emitOutput(TASK_ID, "from-replacement");

		await expect(waitForIoMessage(replacementIoSocket)).resolves.toEqual(Buffer.from("from-replacement", "utf8"));
		expect(terminalManager.getOutputListenerCount(TASK_ID)).toBe(1);

		await closeSocket(replacementIoSocket.socket);
		await closeSocket(controlSocket.socket);
	});

	it("replaces control sockets for the same clientId and keeps restore ownership on the newer socket", async () => {
		const controlUrl = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-a`;
		const firstControlSocket = await openQueuedWebSocket(controlUrl);

		const firstClose = once(firstControlSocket.socket, "close");
		const replacementControlSocket = await openQueuedWebSocket(controlUrl);
		await firstClose;

		await waitForControlMessage(replacementControlSocket, (message) => message.type === "restore");
		await expectNoQueuedMessage(replacementControlSocket);
		expect(terminalManager.getRestoreSnapshot).toHaveBeenCalledTimes(1);

		await closeSocket(replacementControlSocket.socket);
	});

	async function sendAndConfirm(control: QueuedWebSocket, message: RuntimeTerminalWsClientMessage) {
		// WebSocket frames are ordered: the pong fences the server's synchronous ack handling.
		control.socket.send(JSON.stringify(message));
		control.socket.ping();
		await once(control.socket, "pong");
	}

	async function openRestoredViewer(clientId: string) {
		const query = `taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=${clientId}`;
		const io = await openQueuedWebSocket(`${runtimeUrl}/api/terminal/io?${query}`);
		const control = await openQueuedWebSocket(`${runtimeUrl}/api/terminal/control?${query}`);
		control.socket.send(JSON.stringify({ type: "resize", cols: 80, rows: 24 }));
		await waitForControlMessage(control, (message) => message.type === "restore");
		await sendAndConfirm(control, { type: "restore_complete" });
		return { io, control };
	}

	it.each([true, false])("retires only the stalled viewer (control lost: %s)", async (loseControl) => {
		const healthy = await openRestoredViewer("healthy");
		const stalled = await openRestoredViewer("stalled");
		vi.useFakeTimers();
		terminalManager.emitOutput(TASK_ID, "x".repeat(120_000));
		vi.advanceTimersByTime(4);
		await Promise.all([waitForIoMessage(healthy.io), waitForIoMessage(stalled.io)]);
		if (loseControl) await closeSocket(stalled.control.socket);
		const ioClosed = once(stalled.io.socket, "close");
		const controlClosed = loseControl ? null : once(stalled.control.socket, "close");
		vi.advanceTimersByTime(OUTPUT_STALL_TIMEOUT_MS - 100);
		await sendAndConfirm(healthy.control, { type: "output_ack", bytes: loseControl ? 120_000 : 60_000 });
		expect(terminalManager.resumeOutput).not.toHaveBeenCalled();
		vi.advanceTimersByTime(200);
		expect(inputWriters[0]?.dispose).not.toHaveBeenCalled();
		expect(inputWriters[1]?.dispose).toHaveBeenCalledOnce();
		expect((await ioClosed)[0]).toBe(1013);
		if (controlClosed) expect((await controlClosed)[0]).toBe(1013);
		expect(bridge.getDiagnosticSnapshot().viewers).toMatchObject([
			{ clientId: "healthy", backpressured: !loseControl },
		]);
		if (!loseControl) {
			expect(terminalManager.resumeOutput).not.toHaveBeenCalled();
			await sendAndConfirm(healthy.control, { type: "output_ack", bytes: 60_000 });
		}
		expect(terminalManager.resumeOutput).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(OUTPUT_STALL_TIMEOUT_MS);
		terminalManager.emitOutput(TASK_ID, "still live");
		await expect(waitForIoMessage(healthy.io)).resolves.toEqual(Buffer.from("still live"));
		const recovered = await openRestoredViewer("stalled");
		expect(terminalManager.getRestoreSnapshot).toHaveBeenCalledTimes(3);
		terminalManager.emitOutput(TASK_ID, "after restore");
		vi.advanceTimersByTime(4);
		await expect(waitForIoMessage(recovered.io)).resolves.toEqual(Buffer.from("after restore"));
	});

	it("does not release or fail a replacement IO pause at the retired connection's deadline", async () => {
		const { io, control } = await openRestoredViewer("replacing");
		vi.useFakeTimers();
		terminalManager.emitOutput(TASK_ID, "x".repeat(120_000));
		vi.advanceTimersByTime(4);
		await waitForIoMessage(io);
		vi.advanceTimersByTime(OUTPUT_STALL_TIMEOUT_MS / 2);
		const replacement = await openQueuedWebSocket(io.socket.url);
		expect(terminalManager.resumeOutput).toHaveBeenCalledOnce();
		terminalManager.emitOutput(TASK_ID, "y".repeat(120_000));
		vi.advanceTimersByTime(4);
		await waitForIoMessage(replacement);
		vi.advanceTimersByTime(OUTPUT_STALL_TIMEOUT_MS / 2);
		expect(terminalManager.resumeOutput).toHaveBeenCalledOnce();
		expect(bridge.getDiagnosticSnapshot().viewers).toMatchObject([{ backpressured: true }]);
		await sendAndConfirm(control, { type: "output_ack", bytes: 120_000 });
		expect(terminalManager.resumeOutput).toHaveBeenCalledTimes(2);
	});

	it("preserves a replacement control restoring while the old IO stalls", async () => {
		const { io, control } = await openRestoredViewer("replacing");
		vi.useFakeTimers();
		terminalManager.emitOutput(TASK_ID, "x".repeat(120_000));
		vi.advanceTimersByTime(4);
		await waitForIoMessage(io);
		vi.advanceTimersByTime(OUTPUT_STALL_TIMEOUT_MS / 2);
		const replacement = await openQueuedWebSocket(control.socket.url);
		await sendAndConfirm(replacement, { type: "resize", cols: 80, rows: 24 });
		const ioClosed = once(io.socket, "close");
		vi.advanceTimersByTime(OUTPUT_STALL_TIMEOUT_MS / 2 + 100);
		expect((await ioClosed)[0]).toBe(1013);
		await waitForControlMessage(replacement, (message) => message.type === "restore");
		await sendAndConfirm(replacement, { type: "restore_complete" });
		expect(terminalManager.resumeOutput).toHaveBeenCalledOnce();
		expect(bridge.getDiagnosticSnapshot().viewers).toMatchObject([{ restoreComplete: true, controlConnected: true }]);
	});

	it("keeps the PTY paused until every backpressured viewer drains", async () => {
		const ioUrlA = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-a`;
		const controlUrlA = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-a`;
		const ioUrlB = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-b`;
		const controlUrlB = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-b`;

		const ioSocketA = await openQueuedWebSocket(ioUrlA);
		const controlSocketA = await openQueuedWebSocket(controlUrlA);
		const ioSocketB = await openQueuedWebSocket(ioUrlB);
		const controlSocketB = await openQueuedWebSocket(controlUrlB);

		await waitForControlMessage(controlSocketA, (message) => message.type === "restore");
		await waitForControlMessage(controlSocketB, (message) => message.type === "restore");
		controlSocketA.socket.send(JSON.stringify({ type: "restore_complete" }));
		controlSocketB.socket.send(JSON.stringify({ type: "restore_complete" }));

		const output = "x".repeat(120_000);
		terminalManager.emitOutput(TASK_ID, output);

		const outputA = await waitForIoMessage(ioSocketA);
		const outputB = await waitForIoMessage(ioSocketB);
		expect(outputA.byteLength).toBe(Buffer.byteLength(output));
		expect(outputB.byteLength).toBe(Buffer.byteLength(output));
		expect(terminalManager.pauseOutput).toHaveBeenCalledTimes(1);

		controlSocketA.socket.send(JSON.stringify({ type: "output_ack", bytes: outputA.byteLength }));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(terminalManager.resumeOutput).not.toHaveBeenCalled();

		controlSocketB.socket.send(JSON.stringify({ type: "output_ack", bytes: outputB.byteLength }));
		await waitForAssertion(() => {
			expect(terminalManager.resumeOutput).toHaveBeenCalledTimes(1);
		});

		await closeSocket(ioSocketA.socket);
		await closeSocket(controlSocketA.socket);
		await closeSocket(ioSocketB.socket);
		await closeSocket(controlSocketB.socket);
	});

	it("resumes the PTY when the last backpressured viewer disconnects before acknowledging", async () => {
		const ioUrlA = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-a`;
		const controlUrlA = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-a`;
		const ioUrlB = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-b`;
		const controlUrlB = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-b`;

		const ioSocketA = await openQueuedWebSocket(ioUrlA);
		const controlSocketA = await openQueuedWebSocket(controlUrlA);
		const ioSocketB = await openQueuedWebSocket(ioUrlB);
		const controlSocketB = await openQueuedWebSocket(controlUrlB);

		await waitForControlMessage(controlSocketA, (message) => message.type === "restore");
		await waitForControlMessage(controlSocketB, (message) => message.type === "restore");
		controlSocketA.socket.send(JSON.stringify({ type: "restore_complete" }));
		controlSocketB.socket.send(JSON.stringify({ type: "restore_complete" }));

		const output = "x".repeat(120_000);
		terminalManager.emitOutput(TASK_ID, output);

		const outputA = await waitForIoMessage(ioSocketA);
		await waitForIoMessage(ioSocketB);
		expect(terminalManager.pauseOutput).toHaveBeenCalledTimes(1);

		controlSocketA.socket.send(JSON.stringify({ type: "output_ack", bytes: outputA.byteLength }));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(terminalManager.resumeOutput).not.toHaveBeenCalled();

		await closeSocket(ioSocketB.socket);
		await closeSocket(controlSocketB.socket);
		await waitForAssertion(() => {
			expect(terminalManager.resumeOutput).toHaveBeenCalledTimes(1);
		});

		await closeSocket(ioSocketA.socket);
		await closeSocket(controlSocketA.socket);
	});

	it("returns an error for invalid control payloads without destabilizing sibling viewers", async () => {
		const ioUrlA = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-a`;
		const controlUrlA = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-a`;
		const ioUrlB = `${runtimeUrl}/api/terminal/io?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-b`;
		const controlUrlB = `${runtimeUrl}/api/terminal/control?taskId=${TASK_ID}&projectId=${PROJECT_ID}&clientId=client-b`;

		const ioSocketA = await openQueuedWebSocket(ioUrlA);
		const controlSocketA = await openQueuedWebSocket(controlUrlA);
		const ioSocketB = await openQueuedWebSocket(ioUrlB);
		const controlSocketB = await openQueuedWebSocket(controlUrlB);

		await waitForControlMessage(controlSocketA, (message) => message.type === "restore");
		await waitForControlMessage(controlSocketB, (message) => message.type === "restore");
		controlSocketA.socket.send("not-json");
		const errorMessage = await waitForControlMessage(
			controlSocketA,
			(message) => message.type === "error" && message.message === "Invalid terminal control payload.",
		);
		expect(errorMessage.type).toBe("error");

		controlSocketA.socket.send(JSON.stringify({ type: "restore_complete" }));
		controlSocketB.socket.send(JSON.stringify({ type: "restore_complete" }));
		terminalManager.emitOutput(TASK_ID, "still-broadcasting");

		await expect(waitForIoMessage(ioSocketA)).resolves.toEqual(Buffer.from("still-broadcasting", "utf8"));
		await expect(waitForIoMessage(ioSocketB)).resolves.toEqual(Buffer.from("still-broadcasting", "utf8"));

		await closeSocket(ioSocketA.socket);
		await closeSocket(controlSocketA.socket);
		await closeSocket(ioSocketB.socket);
		await closeSocket(controlSocketB.socket);
	});
});
