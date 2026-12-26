import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browserHostIntegrations } from "@/runtime/browser-host-integrations";
import { SlotRenderer } from "@/terminal/slot-renderer";
import { SlotResizeManager } from "@/terminal/slot-resize-manager";
import { getTerminalGeometry, reportTerminalGeometry } from "@/terminal/terminal-geometry-registry";
import {
	_resetPoolForTesting,
	acquireForTask,
	collectTerminalDiagnosticState,
	getSlotForTask,
	isTerminalSessionRunning,
	reconnectTaskTerminalForProject,
	releaseAll,
	writeToTerminalBuffer,
} from "@/terminal/terminal-pool";
import { TerminalSlot } from "@/terminal/terminal-slot";
import { createTestTaskSessionSummary } from "@/test-utils/task-session-factory";

// Keep the real socket manager, write queue, xterm parser and clipboard addon.
// Simulate late browser deliveries even after close() has been requested.
class TestSocket extends EventTarget {
	static readonly OPEN = 1;
	static readonly instances: TestSocket[] = [];
	readyState = TestSocket.OPEN;
	onopen?: () => void;
	onmessage?: (event: MessageEvent) => void;
	onclose?: () => void;
	send = vi.fn();
	close = vi.fn(() => {
		this.readyState = 3;
		this.onclose?.();
	});
	constructor(readonly url: string) {
		super();
		TestSocket.instances.push(this);
	}
	emit(data: string) {
		const event = new MessageEvent("message", { data });
		this.dispatchEvent(event);
		this.onmessage?.(event);
	}
}

const appearance = { cursorColor: "#fff", terminalBackgroundColor: "#000" };
const clipboardRequests = "\x1b[6n\x1b]52;c;aGk=\x07\x1b]52;c;?\x07";
function summary(taskId: string, taskCreatedAt: number, sessionInstanceId = "launch") {
	return createTestTaskSessionSummary({
		taskId,
		taskCreatedAt,
		sessionInstanceId,
		agentId: "codex",
		state: "running",
		pid: 123,
		startedAt: 100,
	});
}

function open(projectId: string, taskId = "same", taskCreatedAt = 1) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const attachment = acquireForTask(taskId, projectId, taskCreatedAt, container);
	const { terminal } = attachment;
	const io = TestSocket.instances.at(-2)!;
	const control = TestSocket.instances.at(-1)!;
	const onSummary = vi.fn();
	const onInputSessionChange = vi.fn();
	const onConnectionReady = vi.fn();
	terminal.subscribe({ onSummary, onInputSessionChange, onConnectionReady });
	terminal.show(appearance, { isVisible: true });
	io.onopen?.();
	control.onopen?.();
	return {
		...attachment,
		io,
		control,
		container,
		onSummary,
		onInputSessionChange,
		onConnectionReady,
		async restore(snapshot: string) {
			control.emit(JSON.stringify({ type: "state", summary: summary(taskId, taskCreatedAt) }));
			control.emit(JSON.stringify({ type: "restore", snapshot, cols: 96, rows: 30 }));
			await vi.waitFor(() =>
				expect(control.send).toHaveBeenCalledWith(JSON.stringify({ type: "restore_complete" })),
			);
		},
	};
}

describe("task viewer attachment ownership", () => {
	beforeEach(() => {
		vi.stubGlobal("WebSocket", TestSocket);
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
			window.setTimeout(() => callback(0), 0),
		);
		vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
		vi.spyOn(SlotRenderer.prototype, "openWhenFontsReady").mockImplementation(() => {});
		vi.spyOn(SlotRenderer.prototype, "listenForDprChange").mockImplementation(() => {});
		vi.spyOn(SlotResizeManager.prototype, "observe").mockImplementation(() => {});
		vi.spyOn(browserHostIntegrations, "readClipboardText").mockResolvedValue("clipboard");
		vi.spyOn(browserHostIntegrations, "writeClipboardText").mockResolvedValue(undefined);
	});
	afterEach(() => {
		_resetPoolForTesting();
		TestSocket.instances.length = 0;
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		document.body.replaceChildren();
	});

	it.each(["a", "b"])(
		"releases both sockets immediately and restores on a switch from project a to %s",
		async (project) => {
			const stop = vi.spyOn(TerminalSlot.prototype, "stop");
			const first = open("a");
			await first.restore("first prompt");
			expect(first.onInputSessionChange).toHaveBeenLastCalledWith(summary("same", 1));
			reportTerminalGeometry("same", { cols: 90, rows: 31 });
			first.io.emit(clipboardRequests); // queued, but not parsed yet
			first.release();
			expect(first.io.close).toHaveBeenCalledOnce();
			expect(first.control.close).toHaveBeenCalledOnce();
			expect(first.control.send).not.toHaveBeenCalledWith(JSON.stringify({ type: "stop" }));
			expect(stop).not.toHaveBeenCalled();
			expect(first.container.childElementCount).toBe(0);
			expect(getTerminalGeometry("same")).toBeNull();
			expect(getSlotForTask("same", "a")).toBeNull();
			expect(first.onInputSessionChange).toHaveBeenLastCalledWith(null);
			expect(first.terminal.input("stale")).toBe(false);
			expect(first.terminal.paste("stale")).toBe(false);

			const task = project === "a" ? "different" : "same";
			const next = open(project, task);
			expect(next.terminal).not.toBe(first.terminal);
			expect(next.onSummary).not.toHaveBeenCalled();
			expect(next.onConnectionReady).not.toHaveBeenCalled();
			expect(next.onInputSessionChange).toHaveBeenCalledExactlyOnceWith(null);
			first.io.emit(clipboardRequests);
			first.control.emit(JSON.stringify({ type: "restore", snapshot: "late" }));
			first.control.emit(JSON.stringify({ type: "exit", code: 1 }));
			first.release();
			await next.restore("second prompt");
			expect(next.terminal.readBufferLines()).toEqual(["second prompt"]);
			expect(next.onConnectionReady).toHaveBeenCalledExactlyOnceWith(task);
			expect(next.onInputSessionChange).toHaveBeenLastCalledWith(summary(task, 1));
			expect(next.terminal.getBufferDebugInfo().viewportRows).toBe(30);
			expect(browserHostIntegrations.readClipboardText).not.toHaveBeenCalled();
			expect(browserHostIntegrations.writeClipboardText).not.toHaveBeenCalled();
			expect(first.io.send).not.toHaveBeenCalled();
			expect(next.io.send).not.toHaveBeenCalled();
			expect(isTerminalSessionRunning("a", "same")).toBe(false);
			expect(isTerminalSessionRunning(project, task)).toBe(true);
			const write = vi.spyOn(next.terminal, "writeText").mockImplementation(() => {});
			writeToTerminalBuffer("a", "same", "wrong");
			writeToTerminalBuffer(project, task, "right");
			expect(write).toHaveBeenCalledExactlyOnceWith("right");
			expect(next.terminal.input("hello")).toBe(true);
			expect(next.io.send).toHaveBeenCalledExactlyOnceWith("hello");
			next.io.emit("\x1b[6n");
			await vi.waitFor(() => expect(next.io.send).toHaveBeenLastCalledWith("\x1b[1;14R"));
		},
	);

	it.each([1, 2])(
		"reuses only a clean renderer and never old readiness, parser state or sockets (generation %s)",
		async (createdAt) => {
			const first = open("a");
			await first.restore("first prompt");
			first.io.emit("\x1b]52;c;aGk="); // unfinished OSC must not be completed by the next stream
			const disconnect = vi.spyOn(first.terminal, "disconnectFromTask");
			releaseAll();
			await disconnect.mock.results[0]!.value;
			const next = open("a", "same", createdAt);
			expect(next.terminal).toBe(first.terminal);
			expect(next.terminal.readBufferLines()).toEqual([]);
			expect(next.onSummary).not.toHaveBeenCalled();
			expect(next.onConnectionReady).not.toHaveBeenCalled();
			expect(next.onInputSessionChange).toHaveBeenCalledExactlyOnceWith(null);
			for (const socket of [next.io, next.control]) {
				const params = new URL(socket.url).searchParams;
				expect(params.get("clientId")).not.toBe(new URL(first.io.url).searchParams.get("clientId"));
				expect(params.get("taskCreatedAt")).toBe(String(createdAt));
			}
			first.release(); // late React cleanup for the exact same task and renderer
			first.io.emit(clipboardRequests);
			first.control.emit(JSON.stringify({ type: "restore", snapshot: "obsolete" }));
			expect(next.io.close).not.toHaveBeenCalled();
			expect(next.control.close).not.toHaveBeenCalled();
			await next.restore("\x07restored");
			expect(next.terminal.readBufferLines()).toEqual(["restored"]);
			expect(browserHostIntegrations.writeClipboardText).not.toHaveBeenCalled();
			expect(browserHostIntegrations.readClipboardText).not.toHaveBeenCalled();
			expect(next.io.send).not.toHaveBeenCalled();
			expect(next.control.send).not.toHaveBeenCalledWith(JSON.stringify({ type: "request_restore" }));
		},
	);

	it("keeps a fresh, bounded renderer available even if an old clipboard read has not finished", async () => {
		let finish!: (value: string) => void;
		const read = vi.mocked(browserHostIntegrations.readClipboardText).mockReturnValue(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		const first = open("a");
		first.io.emit("\x1b]52;c;?\x07");
		await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
		const second = open("b");
		const third = open("a");
		expect(first.io.close).toHaveBeenCalledOnce();
		expect(second.control.close).toHaveBeenCalledOnce();
		expect(collectTerminalDiagnosticState().registered.pool).toBe(2);
		expect(TestSocket.instances.filter((socket) => socket.readyState === TestSocket.OPEN)).toEqual([
			third.io,
			third.control,
		]);
		await third.restore("fresh");
		finish("old clipboard");
		third.io.emit("\x1b[6n");
		await vi.waitFor(() => expect(third.io.send).toHaveBeenCalledOnce());
		expect(third.io.send).toHaveBeenCalledWith("\x1b[1;6R");
		expect(first.io.send).not.toHaveBeenCalled();
		expect(second.io.send).not.toHaveBeenCalled();
	});

	it("reconnects a relocated project in place without depending on changed task props", async () => {
		const viewer = open("a");
		await viewer.restore("old location");
		reconnectTaskTerminalForProject("other");
		expect(viewer.io.close).not.toHaveBeenCalled();
		reconnectTaskTerminalForProject("a");
		expect(viewer.io.close).toHaveBeenCalledOnce();
		expect(viewer.control.close).toHaveBeenCalledOnce();
		expect(viewer.onInputSessionChange).toHaveBeenLastCalledWith(null);
		expect(getSlotForTask("same", "a")).toBe(viewer.terminal);
		expect(viewer.container.childElementCount).toBe(1);
		const io = TestSocket.instances.at(-2)!;
		const control = TestSocket.instances.at(-1)!;
		io.onopen?.();
		control.onopen?.();
		const replacement = summary("same", 1, "relocated");
		control.emit(JSON.stringify({ type: "state", summary: replacement }));
		control.emit(JSON.stringify({ type: "restore", snapshot: "" }));
		await vi.waitFor(() => expect(viewer.onInputSessionChange).toHaveBeenLastCalledWith(replacement));
		expect(viewer.terminal.readBufferLines()).toEqual([]);
		expect(viewer.terminal.input("mounted")).toBe(true);
		expect(io.send).toHaveBeenCalledExactlyOnceWith("mounted");
		viewer.release();
		expect(io.close).toHaveBeenCalledOnce();
	});

	it("does not forward a late clipboard reply or ack to a replacement PTY in the mounted viewer", async () => {
		vi.spyOn(console, "trace").mockImplementation(() => {});
		let finish!: (value: string) => void;
		const read = vi.mocked(browserHostIntegrations.readClipboardText).mockReturnValue(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		const first = open("a");
		await first.restore("old");
		first.io.emit("\x1b]52;c;?\x07");
		await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
		const replacement = JSON.stringify({ type: "state", summary: summary("same", 1, "replacement") });
		first.control.emit(replacement);
		const [io, control] = TestSocket.instances.slice(-2) as [TestSocket, TestSocket];
		expect(io).not.toBe(first.io);
		io.onopen?.();
		control.onopen?.();
		control.emit(replacement);
		control.emit(JSON.stringify({ type: "restore", snapshot: "replacement" }));
		await vi.waitFor(() => expect(control.send).toHaveBeenCalledWith(JSON.stringify({ type: "restore_complete" })));
		expect(io.send).not.toHaveBeenCalled();
		expect(control.send).not.toHaveBeenCalledWith(expect.stringContaining("output_ack"));
		finish("old clipboard");
		io.emit("\x1b[6n");
		await vi.waitFor(() => expect(io.send).toHaveBeenCalledExactlyOnceWith("\x1b[1;12R"));
		expect(control.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "output_ack", bytes: 4 }));
		expect(first.terminal.readBufferLines()).toEqual(["replacement"]);
		expect(first.terminal.input("now")).toBe(true);
		expect(io.send).toHaveBeenLastCalledWith("now");
	});
});
