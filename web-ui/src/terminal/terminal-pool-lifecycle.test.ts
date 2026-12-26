import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SlotRenderer } from "@/terminal/slot-renderer";
import { _resetPoolForTesting, collectTerminalDiagnosticState, initPool } from "@/terminal/terminal-pool";
import { createDisabledTerminalPrewarmPolicy, getTerminalPrewarmPolicy } from "@/terminal/terminal-prewarm-policy";
import { TerminalSlot } from "@/terminal/terminal-slot";
import { warnToBrowserConsole } from "@/utils/global-error-capture";

vi.mock("@/utils/global-error-capture", () => ({ warnToBrowserConsole: vi.fn() }));
vi.mock("@/utils/client-logger", () => ({
	createClientLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

describe("local terminal prewarm and renderer lifetime", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.spyOn(SlotRenderer.prototype, "openWhenFontsReady").mockImplementation(() => {});
	});
	afterEach(() => {
		_resetPoolForTesting();
		vi.restoreAllMocks();
		vi.useRealTimers();
		document.body.replaceChildren();
	});

	it("allocates at most two local viewers on demand and never attaches a session on hover", () => {
		const attach = vi.spyOn(TerminalSlot.prototype, "connectToTask");
		createDisabledTerminalPrewarmPolicy().requestTaskHoverPrewarm("task", "a");
		expect(collectTerminalDiagnosticState().registered.pool).toBe(0);
		const policy = getTerminalPrewarmPolicy();
		for (const project of ["a", "b", "a"]) {
			policy.requestTaskHoverPrewarm("same-task", project);
		}
		vi.advanceTimersByTime(12_000);
		expect(attach).not.toHaveBeenCalled();
		expect(collectTerminalDiagnosticState().poolSlots.map((slot) => slot.role)).toEqual(["FREE", "FREE"]);
	});

	it("recycles one free renderer without growing the pool or attaching it", () => {
		initPool();
		const dispose = vi.spyOn(TerminalSlot.prototype, "dispose");
		const attach = vi.spyOn(TerminalSlot.prototype, "attachToStageContainer");
		vi.advanceTimersByTime(3 * 60_000);
		expect(dispose).toHaveBeenCalledOnce();
		expect(attach).not.toHaveBeenCalled();
		expect(collectTerminalDiagnosticState().registered.pool).toBe(2);
	});

	it("exposes the console-safe state dump and warns on excess DOM terminals", () => {
		initPool();
		for (let i = 0; i < 9; i++) {
			const textarea = document.createElement("textarea");
			textarea.className = "xterm-helper-textarea";
			document.body.appendChild(textarea);
		}
		expect(typeof window.__quarterdeckDumpTerminalState).toBe("function");
		expect(collectTerminalDiagnosticState().dom.helperTextareasMissingId).toBe(9);
		vi.advanceTimersByTime(60_001);
		expect(warnToBrowserConsole).toHaveBeenCalledWith(
			expect.stringContaining("terminal DOM count exceeded expected ceiling"),
			expect.objectContaining({ helperTextareas: 9, threshold: 8 }),
		);
	});
});
