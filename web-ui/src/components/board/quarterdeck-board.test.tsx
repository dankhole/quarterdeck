import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuarterdeckBoard } from "@/components/board/quarterdeck-board";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useBoardCard } from "@/hooks/board/use-board-card";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { CardActionsProvider, type ReactiveCardState } from "@/state/card-actions-context";
import { createTestTaskSessionSummary } from "@/test-utils/task-session-factory";
import type { BoardData } from "@/types";

// Spy on the per-card hook (wrapping, not replacing, its real implementation)
// so render-isolation tests can tell which cards actually re-rendered without
// building new render-count infrastructure. useBoardCard runs unconditionally
// at the top of BoardCard, so a bailed memo(BoardCard) never invokes it.
vi.mock("@/hooks/board/use-board-card", async () => {
	const actual = await vi.importActual<typeof import("@/hooks/board/use-board-card")>("@/hooks/board/use-board-card");
	return { ...actual, useBoardCard: vi.fn(actual.useBoardCard) };
});

const prepareRenderer = vi.hoisted(() => vi.fn());
vi.mock("@/terminal/terminal-prewarm-policy", () => ({
	getTerminalPrewarmPolicy: () => ({ requestTaskHoverPrewarm: prepareRenderer }),
}));

const reactive: ReactiveCardState = {
	moveToTrashLoadingById: {},
	isLlmGenerationDisabled: false,
};
const noop = () => {};
const card = (id: string) => ({
	id,
	title: id,
	prompt: `Prompt for ${id}`,
	baseRef: "main",
	createdAt: 1,
	updatedAt: 1,
});
const data: BoardData = {
	columns: [
		{ id: "in_progress", title: "In Progress", cards: [card("working")] },
		{ id: "review", title: "Review", cards: [card("draft")] },
		{ id: "trash", title: "Trash", cards: [card("archived")] },
	],
};

describe("QuarterdeckBoard grid", () => {
	let container: HTMLDivElement;
	let root: Root;
	beforeEach(() => {
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		vi.restoreAllMocks();
	});
	it("keeps Trash visible without mounting its cards until expanded", async () => {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<CardActionsProvider stable={{}} reactive={reactive}>
						<QuarterdeckBoard data={data} taskSessions={{}} onCardSelect={noop} />
					</CardActionsProvider>
				</TooltipProvider>,
			),
		);
		expect(container.querySelector('[data-task-id="archived"]')).toBeNull();
		const trash = container.querySelector<HTMLButtonElement>('[aria-controls="board-trash-cards"]')!;
		expect(trash.textContent).toContain("Trash");
		for (const [id, tone] of [
			["in_progress", "bg-status-blue"],
			["review", "bg-status-green"],
			["trash", "bg-text-secondary"],
		]) {
			const dot = container.querySelector(`section[data-column-id="${id}"] span.${tone}`);
			expect(dot?.classList.contains("size-[9px]")).toBe(true);
			expect(dot?.classList.contains("rounded-full")).toBe(true);
		}
		expect(trash.getAttribute("aria-expanded")).toBe("false");
		await act(async () => trash.click());
		expect(container.querySelector('[data-task-id="archived"]')).not.toBeNull();
		expect(container.querySelectorAll(".kb-board-grid")).toHaveLength(3);
	});
	it("sizes each section from its own card count, including a task being edited", async () => {
		const board: BoardData = {
			columns: data.columns.map((column) =>
				column.id === "review" ? { ...column, cards: [...column.cards, card("second")] } : column,
			),
		};
		await act(async () =>
			root.render(
				<TooltipProvider>
					<CardActionsProvider stable={{}} reactive={reactive}>
						<QuarterdeckBoard
							data={board}
							taskSessions={{}}
							onCardSelect={noop}
							editingTaskId="draft"
							inlineTaskEditor={<form />}
						/>
					</CardActionsProvider>
				</TooltipProvider>,
			),
		);
		const counts = Array.from(container.querySelectorAll<HTMLElement>(".kb-board-grid"), (grid) =>
			grid.style.getPropertyValue("--board-card-count"),
		);
		expect(counts).toEqual(["1", "2"]);
	});

	it("prepares an actionable Board card on keyboard focus without opening it", ({ onTestFinished }) => {
		vi.useFakeTimers();
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const taskCardScope = {
			currentProjectId: "live",
			canUseCurrentBoard: true,
			canPrepareRenderer: true,
			removingProjectId: null,
		};
		const onCardSelect = vi.fn();
		const taskSessions = { working: createTestTaskSessionSummary({ taskId: "working", taskCreatedAt: 1, pid: 42 }) };
		act(() =>
			root.render(
				<TooltipProvider>
					<CardActionsProvider stable={{ taskCardScope }} reactive={reactive}>
						<QuarterdeckBoard data={data} taskSessions={taskSessions} onCardSelect={onCardSelect} />
					</CardActionsProvider>
				</TooltipProvider>,
			),
		);
		act(() => {
			container.querySelector<HTMLElement>('[aria-label="Open working"]')!.focus();
			vi.advanceTimersByTime(200);
		});
		expect(prepareRenderer).toHaveBeenCalledExactlyOnceWith("working", "live");
		expect(onCardSelect).not.toHaveBeenCalled();
	});

	it("opens a Review card on click or Enter and only edits via its explicit action", async () => {
		const onCardSelect = vi.fn();
		const onEditTask = vi.fn();
		await act(async () =>
			root.render(
				<TooltipProvider>
					<CardActionsProvider stable={{}} reactive={reactive}>
						<QuarterdeckBoard data={data} taskSessions={{}} onCardSelect={onCardSelect} onEditTask={onEditTask} />
					</CardActionsProvider>
				</TooltipProvider>,
			),
		);
		const task = container.querySelector<HTMLElement>('[role="link"][aria-label="Open draft"]')!;
		await act(async () => task.click());
		await act(async () => task.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
		expect(container.querySelector('[title^="Drag to move"]')).toBeNull();
		expect(onCardSelect.mock.calls).toEqual([["draft"], ["draft"]]);
		expect(onEditTask).not.toHaveBeenCalled();
		await act(async () => task.querySelector<HTMLButtonElement>('[aria-label="Edit prompt"]')!.click());
		expect(onEditTask).toHaveBeenCalledExactlyOnceWith(card("draft"));
		expect(onCardSelect).toHaveBeenCalledTimes(2);
	});

	it.each(["unavailable", "preview"])(
		"keeps %s board cards readable while removing every task action",
		async (mode) => {
			const onAction = vi.fn();
			await act(async () =>
				root.render(
					<TooltipProvider>
						<CardActionsProvider
							stable={{
								taskCardScope: {
									currentProjectId: "project",
									canUseCurrentBoard: mode !== "preview",
									canPrepareRenderer: true,
									removingProjectId: null,
								},
								onStartTask: onAction,
								onRestartSessionTask: onAction,
								onMoveToTrashTask: onAction,
								onRestoreFromTrashTask: onAction,
								onHardDeleteTrashTask: onAction,
								onRegenerateTitleTask: onAction,
								onUpdateTaskTitle: onAction,
								onTogglePinTask: onAction,
							}}
							reactive={reactive}
						>
							<QuarterdeckBoard
								readOnly={mode === "unavailable"}
								data={data}
								taskSessions={{}}
								onCardSelect={onAction}
								onEditTask={onAction}
								onClearTrash={onAction}
							/>
						</CardActionsProvider>
					</TooltipProvider>,
				),
			);
			expect(container.textContent).toContain("Prompt for working");
			expect(container.textContent).toContain("Prompt for draft");
			await act(async () => {
				const working = container.querySelector<HTMLElement>('[data-task-id="working"]')!;
				working.click();
				working.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
				container.querySelector<HTMLElement>('[data-task-id="draft"]')!.click();
				container.querySelector<HTMLButtonElement>('[aria-controls="board-trash-cards"]')!.click();
			});
			expect(container.querySelector('[data-task-id="archived"]')).not.toBeNull();
			expect(container.querySelectorAll("button")).toHaveLength(1);
			expect(container.querySelector('[role="link"]')).toBeNull();
			expect(container.querySelector("textarea")).toBeNull();
			expect(onAction).not.toHaveBeenCalled();
		},
	);

	it("does not re-render an unrelated card when only one task's session summary changes", async () => {
		// Stable (module-scope) no-ops: a fresh inline closure passed as
		// onCardSelect on every render would itself defeat the very
		// memoization this test verifies, the same way an unmemoized caller in
		// the real app would.
		function Harness({ taskSessions }: { taskSessions: Record<string, RuntimeTaskSessionSummary> }) {
			return (
				<TooltipProvider>
					<CardActionsProvider stable={{}} reactive={reactive}>
						<QuarterdeckBoard data={data} taskSessions={taskSessions} onCardSelect={noop} />
					</CardActionsProvider>
				</TooltipProvider>
			);
		}
		const sessionSummary = createTestTaskSessionSummary({
			taskId: "working",
			state: "running",
			agentId: "codex",
			sessionLaunchPath: "/tmp/project",
			startedAt: 1,
			updatedAt: 1,
			lastOutputAt: 1,
			lastHookAt: 1,
		});
		await act(async () => root.render(<Harness taskSessions={{ working: sessionSummary }} />));

		vi.mocked(useBoardCard).mockClear();
		const updatedSummary: RuntimeTaskSessionSummary = {
			...sessionSummary,
			updatedAt: 2,
			progressMessage: "halfway there",
		};
		await act(async () => root.render(<Harness taskSessions={{ working: updatedSummary }} />));

		const rerenderedTaskIds = vi.mocked(useBoardCard).mock.calls.map(([input]) => input.card.id);
		expect(rerenderedTaskIds).toContain("working");
		expect(rerenderedTaskIds).not.toContain("draft");
	});
});
