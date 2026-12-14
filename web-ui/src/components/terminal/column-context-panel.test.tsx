import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ColumnContextPanel } from "@/components/terminal/column-context-panel";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CardActionsProvider, type ReactiveCardState, type StableCardActions } from "@/state/card-actions-context";
import { createTestTaskOutstandingInteraction, createTestTaskSessionSummary } from "@/test-utils/task-session-factory";
import type { BoardColumn, CardSelection } from "@/types";

const dndMock = vi.hoisted(() => ({
	onBeforeCapture: null as ((start: { draggableId: string }) => void) | null,
	onDragEnd: null as ((result: object) => void) | null,
}));

vi.mock("@hello-pangea/dnd", () => {
	return {
		DragDropContext: ({
			children,
			onBeforeCapture,
			onDragEnd,
		}: {
			children: ReactNode;
			onBeforeCapture: (start: { draggableId: string }) => void;
			onDragEnd: (result: object) => void;
		}) => {
			dndMock.onBeforeCapture = onBeforeCapture;
			dndMock.onDragEnd = onDragEnd;
			return <>{children}</>;
		},
		Draggable: ({ children }: { children: (provided: object, snapshot: { isDragging: boolean }) => ReactNode }) =>
			children(
				{ draggableProps: { "data-draggable": "true" }, dragHandleProps: { tabIndex: 0 } },
				{ isDragging: false },
			),
		Droppable: ({
			children,
			droppableId,
			isDropDisabled,
		}: {
			children: (provided: { innerRef: () => void; droppableProps: object; placeholder: ReactNode }) => ReactNode;
			droppableId: string;
			isDropDisabled: boolean;
		}) => (
			<div data-droppable-id={droppableId} data-drop-disabled={isDropDisabled ? "true" : "false"}>
				{children({ innerRef: () => {}, droppableProps: {}, placeholder: null })}
			</div>
		),
	};
});

const noopStableActions: StableCardActions = {};
const noopReactiveState: ReactiveCardState = {
	moveToTrashLoadingById: {},
	isLlmGenerationDisabled: false,
};

function TestCardActions({
	children,
	stable = noopStableActions,
}: {
	children: ReactNode;
	stable?: StableCardActions;
}) {
	return (
		<TooltipProvider>
			<CardActionsProvider stable={stable} reactive={noopReactiveState}>
				{children}
			</CardActionsProvider>
		</TooltipProvider>
	);
}

vi.mock("@/state/sort-column-cards", () => ({
	sortColumnCards: (cards: unknown[]) => cards,
}));

function createCard(id: string, prompt: string) {
	return {
		id,
		title: null,
		prompt,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
	};
}

function createSelection(columns: BoardColumn[], taskId: string): CardSelection {
	for (const column of columns) {
		const card = column.cards.find((candidate) => candidate.id === taskId);
		if (card) {
			return {
				card,
				column,
				allColumns: columns,
			};
		}
	}
	throw new Error(`Could not find task ${taskId}.`);
}

describe("ColumnContextPanel", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;
	let scrollIntoViewMock: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		scrollIntoViewMock = vi.fn();
		Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
			configurable: true,
			value: scrollIntoViewMock,
		});
		vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback: FrameRequestCallback) => {
			callback(0);
			return 1;
		});
		vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		vi.restoreAllMocks();
		dndMock.onBeforeCapture = null;
		dndMock.onDragEnd = null;
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("keeps sidebar cards draggable and forwards allowed board moves", async () => {
		const columns: BoardColumn[] = [
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [createCard("task-1", "Saved task")] },
			{ id: "trash", title: "Trash", cards: [] },
		];
		const onTaskDragEnd = vi.fn();

		await act(async () => {
			root.render(
				<TestCardActions>
					<ColumnContextPanel
						selection={createSelection(columns, "task-1")}
						onCardSelect={() => {}}
						onTaskDragEnd={onTaskDragEnd}
						taskSessions={{}}
					/>
				</TestCardActions>,
			);
		});

		const task = container.querySelector('[data-task-id="task-1"]');
		expect(task?.getAttribute("data-draggable")).toBe("true");
		expect(task?.querySelector<HTMLElement>('[role="button"][aria-label="Move Saved task"]')?.tabIndex).toBe(0);

		await act(async () => {
			dndMock.onBeforeCapture?.({ draggableId: "task-1" });
		});

		expect(container.querySelector('[data-droppable-id="in_progress"]')?.getAttribute("data-drop-disabled")).toBe(
			"true",
		);
		expect(container.querySelector('[data-droppable-id="review"]')?.getAttribute("data-drop-disabled")).toBe("false");
		expect(container.querySelector('[data-droppable-id="trash"]')?.getAttribute("data-drop-disabled")).toBe("false");

		const result = {
			draggableId: "task-1",
			type: "CARD",
			source: { droppableId: "review", index: 0 },
			destination: { droppableId: "trash", index: 0 },
			reason: "DROP",
			mode: "FLUID",
			combine: null,
		};
		await act(async () => {
			dndMock.onDragEnd?.(result);
		});

		expect(onTaskDragEnd).toHaveBeenCalledWith(result);
	});

	it("opens Review cards without a chat, without a separate group", async () => {
		const onCreateTask = vi.fn();
		const onCardSelect = vi.fn();
		const columns: BoardColumn[] = [
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [createCard("task-1", "Completed work")] },
			{ id: "trash", title: "Trash", cards: [] },
		];
		const renderPanel = () =>
			root.render(
				<TestCardActions>
					<ColumnContextPanel
						selection={createSelection(columns, "task-1")}
						onCardSelect={onCardSelect}
						onTaskDragEnd={() => {}}
						taskSessions={{}}
						onCreateTask={onCreateTask}
					/>
				</TestCardActions>,
			);
		await act(async () => renderPanel());
		expect(container.textContent).not.toContain("Backlog");
		expect(container.querySelector("button")?.getAttribute("aria-label")).toBe("Create task");
		expect(container.querySelector('[aria-label="Start all unstarted tasks"]')).toBeNull();
		await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Create task"]')?.click());
		expect(onCreateTask).toHaveBeenCalledOnce();
		columns[1]!.cards.push(createCard("task-2", "Future work"));
		await act(async () => renderPanel());
		expect(container.querySelector("[data-unstarted-heading]")).toBeNull();
		const task = container.querySelector<HTMLButtonElement>('[data-task-id="task-2"] button');
		expect(task).toBeInstanceOf(HTMLButtonElement);
		await act(async () => task?.click());
		expect(onCardSelect).toHaveBeenCalledExactlyOnceWith("task-2");
	});

	it("keeps the selected task title, metadata, and keyboard status in one button with separate actions", async () => {
		const onCardDoubleClick = vi.fn();
		const onTogglePinTask = vi.fn();
		const onCardSelect = vi.fn();
		const columns: BoardColumn[] = [
			{ id: "review", title: "Review", cards: [{ ...createCard("task-1", "Question about layout"), pinned: true }] },
			{ id: "trash", title: "Trash", cards: [] },
		];
		await act(async () =>
			root.render(
				<TestCardActions stable={{ onTogglePinTask }}>
					<ColumnContextPanel
						selection={createSelection(columns, "task-1")}
						onCardSelect={onCardSelect}
						onCardDoubleClick={onCardDoubleClick}
						onTaskDragEnd={() => {}}
						taskSessions={{
							"task-1": createTestTaskSessionSummary({
								agentId: "pi",
								outstandingInteraction: createTestTaskOutstandingInteraction(),
							}),
						}}
					/>
				</TestCardActions>,
			),
		);
		const task = container.querySelector('[data-task-id="task-1"]')!;
		const button = task.querySelector<HTMLButtonElement>('button[aria-current="true"]')!;
		expect(button.title).toBe("Needs input");
		const footer = task.querySelector("[data-board-card-footer]");
		expect(footer?.querySelector('[data-task-status="needs_input"]')?.getAttribute("aria-label")).toBe("Needs input");
		expect(button.querySelector("[data-board-card-header]")?.textContent).toBe("Question about layout");
		expect(button.querySelector('[aria-label="Pinned to top"]')).toBeNull();
		expect(footer?.querySelector('[aria-label="Pinned to top"] svg')?.getAttribute("width")).toBe("14");
		expect(button.children[1]?.textContent).toBe("from main");
		expect(button.querySelector(".kb-card-status-on-focus")?.textContent).toBe("Needs input");
		expect(button.querySelector("button")).toBeNull();
		await act(async () => button.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
		expect(onCardDoubleClick).toHaveBeenCalledExactlyOnceWith("task-1");
		await act(async () => footer?.querySelector<HTMLButtonElement>('button[aria-label="Unpin task"]')?.click());
		expect(onTogglePinTask).toHaveBeenCalledExactlyOnceWith("task-1");
		expect(onCardSelect).not.toHaveBeenCalled();
	});

	it("centers the selected detail card when the selection changes", async () => {
		const columns: BoardColumn[] = [
			{ id: "in_progress", title: "In Progress", cards: [createCard("task-2", "In progress task")] },
			{
				id: "review",
				title: "Review",
				cards: [createCard("task-3", "Review task"), createCard("task-1", "Saved task")],
			},
			{ id: "trash", title: "Trash", cards: [] },
		];

		await act(async () => {
			root.render(
				<TestCardActions>
					<ColumnContextPanel
						selection={createSelection(columns, "task-2")}
						onCardSelect={() => {}}
						onTaskDragEnd={() => {}}
						taskSessions={{}}
					/>
				</TestCardActions>,
			);
		});

		expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
		expect(scrollIntoViewMock).toHaveBeenLastCalledWith({
			block: "center",
			inline: "nearest",
		});

		await act(async () => {
			root.render(
				<TestCardActions>
					<ColumnContextPanel
						selection={createSelection(columns, "task-3")}
						onCardSelect={() => {}}
						onTaskDragEnd={() => {}}
						taskSessions={{}}
					/>
				</TestCardActions>,
			);
		});

		expect(scrollIntoViewMock).toHaveBeenCalledTimes(2);
		expect(scrollIntoViewMock).toHaveBeenLastCalledWith({
			block: "center",
			inline: "nearest",
		});
	});
});
