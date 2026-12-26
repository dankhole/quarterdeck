import { registerBrowserTerminalSnapshotProvider } from "@/diagnostics";
import {
	_disposeAllDedicatedTerminalsForTesting,
	disposeAllDedicatedTerminalsForProject,
	disposeDedicatedTerminal,
	type EnsureDedicatedTerminalInput,
	ensureDedicatedTerminal as ensureDedicatedTerminalInRegistry,
	forEachDedicatedTerminal,
	isDedicatedTerminalTaskId,
} from "@/terminal/terminal-dedicated-registry";
import {
	collectTerminalDiagnosticState as collectTerminalDiagnosticStateFromProvider,
	createTerminalDomHealthMonitor,
	installTerminalDiagnosticHook,
	type RegisteredTerminalDiagnosticSnapshot,
	type TerminalDiagnosticSnapshotProvider,
	type TerminalDiagnosticState,
} from "@/terminal/terminal-pool-diagnostics";
import type { SlotRole, TaskTerminalAttachment } from "@/terminal/terminal-pool-types";
import { type PersistentTerminalAppearance, TerminalSlot } from "@/terminal/terminal-slot";
import {
	isTerminalSessionRunning as isTerminalSessionRunningAcrossSurfaces,
	resetAllTerminalRenderers as resetAllTerminalRenderersAcrossSurfaces,
	setTerminalFontWeight as setTerminalFontWeightAcrossSurfaces,
	type TerminalSurfaceProvider,
	writeToTerminalBuffer as writeToTerminalBufferAcrossSurfaces,
} from "@/terminal/terminal-surface-helpers";
import { createClientLogger } from "@/utils/client-logger";

const log = createClientLogger("terminal-pool");

interface ViteHotContext {
	dispose(callback: () => void): void;
}

export type { RegisteredTerminalDiagnosticSnapshot, SlotRole, TerminalDiagnosticState };

const slots: TerminalSlot[] = [];
const resetting = new WeakSet<TerminalSlot>();
let active: TaskTerminalAttachment | null = null;
let rotationTimer: ReturnType<typeof setInterval> | null = null;
let nextSlotId = 0;

// One visible attachment. The spare is local only, so a switch need not wait
// for the previous xterm to finish parsing and resetting its buffer.
const POOL_SIZE = 2;
const ROTATION_INTERVAL_MS = 3 * 60 * 1000;
const DEFAULT_POOL_APPEARANCE: PersistentTerminalAppearance = {
	cursorColor: "#ffffff",
	terminalBackgroundColor: "#000000",
};

function getDedicatedSlotEntries(): { key: string; slot: TerminalSlot }[] {
	const dedicatedSlots: { key: string; slot: TerminalSlot }[] = [];
	forEachDedicatedTerminal((slot, key) => {
		dedicatedSlots.push({ key, slot });
	});
	return dedicatedSlots;
}

const terminalDiagnosticProvider: TerminalDiagnosticSnapshotProvider = {
	getPoolSlots: () => slots,
	getPoolSlotRole: (slot) => (slot === active?.terminal ? "ACTIVE" : "FREE"),
	getDedicatedSlots: getDedicatedSlotEntries,
};

registerBrowserTerminalSnapshotProvider(() => collectTerminalDiagnosticStateFromProvider(terminalDiagnosticProvider));

const terminalSurfaceProvider: TerminalSurfaceProvider = {
	getPoolSlots: () => slots,
	getPooledSlotForTask: getSlotForTask,
	log,
};

const terminalDomHealthMonitor = createTerminalDomHealthMonitor(terminalDiagnosticProvider, log);
const uninstallTerminalDiagnosticHook = installTerminalDiagnosticHook(terminalDiagnosticProvider);

/** Allocate local renderers only. Never open a WebSocket on hover or focus. */
export function warmup(): void {
	if (rotationTimer !== null) return;
	for (let i = 0; i < POOL_SIZE; i++) {
		slots.push(new TerminalSlot(nextSlotId++, DEFAULT_POOL_APPEARANCE));
	}
	rotationTimer = setInterval(rotateOldestFreeSlot, ROTATION_INTERVAL_MS);
	terminalDomHealthMonitor.start();
}

export { warmup as initPool };

/** An activation owns fresh sockets and an initial authoritative restore, never
 * another viewer's connection. Only the initialized local renderer is reusable. */
export function acquireForTask(
	taskId: string,
	projectId: string,
	taskCreatedAt: number | undefined,
	container: HTMLDivElement,
): TaskTerminalAttachment {
	warmup();
	releaseAll();
	// Rapid switches can overtake both resets (e.g. an async OSC 52 read).
	// Replace a busy renderer rather than blocking or sharing its parser.
	const terminal = slots.find((slot) => !resetting.has(slot)) ?? rotateOldestFreeSlot();
	const attachment = {
		terminal,
		release() {
			// Layout cleanup may precede passive cleanup, even for the same task.
			if (active !== attachment) return;
			active = null;
			resetting.add(terminal);
			// Both sockets close synchronously. Only the local buffer drain is async.
			void terminal.disconnectFromTask().then(() => resetting.delete(terminal));
		},
	};
	active = attachment;
	terminal.attachToStageContainer(container);
	terminal.connectToTask(taskId, projectId, taskCreatedAt);
	return attachment;
}

export function releaseAll(): void {
	active?.release();
}

export function reconnectTaskTerminalForProject(projectId: string): void {
	if (active?.terminal.connectedProjectId === projectId) active.terminal.reconnectAfterRelocation();
}

export function getSlotForTask(taskId: string, projectId: string): TerminalSlot | null {
	const terminal = active?.terminal;
	return terminal?.connectedTaskId === taskId && terminal.connectedProjectId === projectId ? terminal : null;
}

/** Recycle one free xterm periodically to avoid stale canvas/WebGL resources. */
function rotateOldestFreeSlot(): TerminalSlot {
	const index = slots.findIndex((slot) => slot !== active?.terminal);
	if (index < 0) throw new Error("Terminal viewer pool exhausted.");
	slots.splice(index, 1)[0]!.dispose();
	const fresh = new TerminalSlot(nextSlotId++, DEFAULT_POOL_APPEARANCE);
	slots.push(fresh);
	return fresh;
}

export { disposeAllDedicatedTerminalsForProject, disposeDedicatedTerminal, isDedicatedTerminalTaskId };

/** Dedicated workspace terminals do not allocate shared task-terminal viewers. */
export function ensureDedicatedTerminal(input: EnsureDedicatedTerminalInput): TerminalSlot {
	terminalDomHealthMonitor.start();
	return ensureDedicatedTerminalInRegistry(input, (appearance) => new TerminalSlot(nextSlotId++, appearance));
}

export function resetAllTerminalRenderers(): void {
	resetAllTerminalRenderersAcrossSurfaces(terminalSurfaceProvider);
}

export function setTerminalFontWeight(weight: number): void {
	setTerminalFontWeightAcrossSurfaces(terminalSurfaceProvider, weight);
}

export function collectTerminalDiagnosticState(): TerminalDiagnosticState {
	return collectTerminalDiagnosticStateFromProvider(terminalDiagnosticProvider);
}

export function writeToTerminalBuffer(projectId: string, taskId: string, text: string): void {
	writeToTerminalBufferAcrossSurfaces(terminalSurfaceProvider, projectId, taskId, text);
}

export function isTerminalSessionRunning(projectId: string, taskId: string): boolean {
	return isTerminalSessionRunningAcrossSurfaces(terminalSurfaceProvider, projectId, taskId);
}

/** @internal — test only. Resets pool-owned state so tests start clean. */
export function _resetPoolForTesting(): void {
	resetPoolState();
}

function resetPoolState(): void {
	active = null;
	terminalDomHealthMonitor.stop();
	for (const slot of slots) slot.dispose();
	slots.length = 0;
	_disposeAllDedicatedTerminalsForTesting();
	if (rotationTimer !== null) clearInterval(rotationTimer);
	rotationTimer = null;
	nextSlotId = 0;
}

const hot = (import.meta as ImportMeta & { hot?: ViteHotContext }).hot;
if (hot) {
	hot.dispose(() => {
		resetPoolState();
		uninstallTerminalDiagnosticHook();
	});
}
