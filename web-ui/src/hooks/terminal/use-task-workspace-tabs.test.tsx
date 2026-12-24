import { createHash, webcrypto } from "node:crypto";
import { getRuntimeTaskWorkspaceTerminalId } from "@runtime-contract";
import { act, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_TAB, LEGACY_SHELL_TAB, taskWorkspaceTabKey } from "@/hooks/terminal/task-workspace-tabs";
import { type UseTaskWorkspaceTabsResult, useTaskWorkspaceTabs } from "@/hooks/terminal/use-task-workspace-tabs";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { createTestTaskSessionSummary } from "@/test-utils/task-session-factory";
import type { CardSelection } from "@/types";

const { start, stop, onSummary, openLegacyShell } = vi.hoisted(() => ({
	start: vi.fn(),
	stop: vi.fn(),
	onSummary: vi.fn(),
	openLegacyShell: vi.fn(),
}));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		runtime: { startShellSession: { mutate: start }, stopTaskSession: { mutate: stop } },
	}),
}));
vi.mock("@/components/app-toaster", () => ({ notifyError: vi.fn() }));

const shortcut = { id: "dev", label: "Dev", command: "server --local\nprintf 'λ'" };
const expectedCommandDigest = createHash("sha256")
	.update(JSON.stringify([shortcut.label, shortcut.command, "run", null]))
	.digest("hex");
const commandTerminalId = getRuntimeTaskWorkspaceTerminalId("task-1", "command", shortcut.id);
const commandTabKey = taskWorkspaceTabKey("command", shortcut.id);
const noSessions: Record<string, RuntimeTaskSessionSummary> = {};
const environment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

function selection(createdAt: number): CardSelection {
	const card = { id: "task-1", title: "Task", prompt: "", createdAt, updatedAt: createdAt, baseRef: "main" };
	const column = { id: "review" as const, title: "Review", cards: [card] };
	return { card, column, allColumns: [column] };
}

function Harness({
	generation,
	projectId,
	sessions,
	receive,
}: {
	generation: number;
	projectId: string;
	sessions: Record<string, RuntimeTaskSessionSummary>;
	receive: (value: UseTaskWorkspaceTabsResult) => void;
}) {
	const [open, setOpen] = useState(false);
	const value = useTaskWorkspaceTabs({
		projectId,
		selectedCard: selection(generation),
		shortcuts: [shortcut],
		sessions,
		isWorkspaceOpen: open,
		showWorkspace: () => setOpen(true),
		hideWorkspace: () => setOpen(false),
		openLegacyShell,
		onSummary,
	});
	useEffect(() => receive(value), [receive, value]);
	return null;
}

describe("task workspace terminals", () => {
	let node: HTMLElement;
	let root: ReturnType<typeof createRoot>;
	let state: UseTaskWorkspaceTabsResult;
	let previousAct: boolean | undefined;
	const receive = (value: UseTaskWorkspaceTabsResult) => {
		state = value;
	};
	const render = (generation = 1, sessions = noSessions, projectId = "project-1") =>
		act(async () => {
			root.render(
				<Harness
					key={`${projectId}:${generation}`}
					generation={generation}
					projectId={projectId}
					sessions={sessions}
					receive={receive}
				/>,
			);
		});

	beforeEach(() => {
		previousAct = environment.IS_REACT_ACT_ENVIRONMENT;
		environment.IS_REACT_ACT_ENVIRONMENT = true;
		window.localStorage.clear();
		vi.stubGlobal("crypto", webcrypto);
		start.mockReset();
		stop.mockReset();
		onSummary.mockReset();
		openLegacyShell.mockReset();
		node = document.createElement("div");
		root = createRoot(node);
	});
	afterEach(() => {
		act(() => root.unmount());
		vi.unstubAllGlobals();
		window.localStorage.clear();
		environment.IS_REACT_ACT_ENVIRONMENT = previousAct;
	});

	it("remembers only shell definitions for the exact project and generation, without launching on mount or selection", async () => {
		await render();
		act(() => expect(state.saveShell("Database logs")).toBeNull());
		const tab = state.tabs[0]!;
		expect(state.activeTab).toBe(taskWorkspaceTabKey("shell", tab.id));
		expect(tab.summary).toBeNull();
		act(() => state.selectTab(AGENT_TAB));
		expect(state.activeTab).toBe(AGENT_TAB);
		expect(start).not.toHaveBeenCalled();
		expect(stop).not.toHaveBeenCalled();

		await render(2);
		expect(state.tabs).toHaveLength(0);
		await render(1, noSessions, "another-project");
		expect(state.tabs).toHaveLength(0);
		await render();
		expect(state.tabs[0]).toMatchObject({ id: tab.id, label: "Database logs", summary: null });
		act(() => state.selectTab(taskWorkspaceTabKey("shell", tab.id)));
		expect(start).not.toHaveBeenCalled();
	});

	it("selects the legacy shell without starting it and leaves the panel open when removing a named shell", async () => {
		await render();
		act(() => state.selectTab(LEGACY_SHELL_TAB));
		expect(state.activeTab).toBe(LEGACY_SHELL_TAB);
		expect(openLegacyShell).not.toHaveBeenCalled();
		act(() => state.startTab(LEGACY_SHELL_TAB));
		expect(openLegacyShell).toHaveBeenCalledOnce();
		act(() => expect(state.saveShell("Scratch")).toBeNull());
		act(() => state.removeShell(state.tabs[0]!.id));
		expect(state.activeTab).toBe(LEGACY_SHELL_TAB);
		expect(state.tabs).toHaveLength(0);
		expect(start).not.toHaveBeenCalled();
		expect(stop).not.toHaveBeenCalled();
	});

	it("selects a live command, stops one exact launch, and starts by ID and digest without raw command text", async () => {
		const running = createTestTaskSessionSummary({
			taskId: commandTerminalId,
			taskCreatedAt: 1,
			sessionInstanceId: "current-launch",
			pid: 123,
		});
		await render(1, { [commandTerminalId]: running });
		await act(async () => state.runShortcut(shortcut.id));
		expect(state.activeTab).toBe(commandTabKey);
		expect(start).not.toHaveBeenCalled();
		await act(async () => state.stopTab(commandTabKey, "old-launch"));
		expect(stop).not.toHaveBeenCalled();
		stop.mockResolvedValue({ ok: true, didExit: true });
		await act(async () => state.stopTab(commandTabKey, "current-launch"));
		expect(stop).toHaveBeenCalledExactlyOnceWith({
			taskId: commandTerminalId,
			sessionInstanceId: "current-launch",
			waitForExit: true,
		});

		const exited = { ...running, pid: null, exitCode: 1 };
		await render(1, { [commandTerminalId]: exited });
		act(() => state.selectTab(AGENT_TAB));
		act(() => state.selectTab(commandTabKey));
		expect(start).not.toHaveBeenCalled();
		start.mockResolvedValue({ ok: true, summary: running });
		await act(async () => {
			state.startTab(commandTabKey);
			await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
		});
		expect(start).toHaveBeenCalledExactlyOnceWith({
			taskId: commandTerminalId,
			projectTaskId: "task-1",
			workspace: { kind: "command", tabId: "dev", taskCreatedAt: 1, expectedCommandDigest },
			cols: expect.any(Number),
			rows: expect.any(Number),
		});
	});

	it("does not launch a command if the task changes while the digest is pending", async () => {
		await render();
		let finishDigest!: (bytes: ArrayBuffer) => void;
		const pendingDigest = new Promise<ArrayBuffer>((resolve) => {
			finishDigest = resolve;
		});
		const digest = vi.spyOn(webcrypto.subtle, "digest").mockReturnValueOnce(pendingDigest);
		try {
			let run!: Promise<void>;
			act(() => {
				run = state.runShortcut(shortcut.id);
			});
			expect(digest).toHaveBeenCalledOnce();
			expect(start).not.toHaveBeenCalled();
			await render(2);
			await act(async () => {
				finishDigest(new ArrayBuffer(32));
				await run;
			});
			expect(start).not.toHaveBeenCalled();
			expect(state.activeTab).toBe(AGENT_TAB);
		} finally {
			digest.mockRestore();
		}
	});

	it("keeps stale-command errors in the existing tab without retrying during tab switches or task rollback", async () => {
		await render();
		start.mockResolvedValue({ ok: false, error: "This saved command changed. Reopen the Run or Test menu." });
		await act(async () => state.runShortcut(shortcut.id));
		expect(start).toHaveBeenCalledWith(
			expect.objectContaining({
				workspace: { kind: "command", tabId: "dev", taskCreatedAt: 1, expectedCommandDigest },
			}),
		);
		expect(state.tabs[0]?.error).toContain("saved command changed");
		act(() => state.selectTab(AGENT_TAB));
		act(() => state.selectTab(commandTabKey));
		expect(state.tabs[0]?.error).toContain("saved command changed");
		const oldRun = state.runShortcut;
		await render(2);
		await expect(oldRun(shortcut.id)).rejects.toThrow("no longer available");
		await render();
		expect(state.activeTab).toBe(AGENT_TAB);
		expect(start).toHaveBeenCalledOnce();
		expect(stop).not.toHaveBeenCalled();
	});
});
