import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CardActionsProvider } from "@/state/card-actions-context";
import type { BoardColumn, CardSelection } from "@/types";
import { ColumnContextPanel } from "./column-context-panel";

it("keeps preview Tasks cards read-only until the board is live", ({ onTestFinished }) => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal(
		"requestAnimationFrame",
		vi.fn(() => 1),
	);
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	onTestFinished(() => {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	});
	const select = vi.fn();
	const open = vi.fn();
	const mutate = vi.fn();
	const card = { id: "draft", title: "Draft task", prompt: "Prompt", baseRef: "main", createdAt: 1, updatedAt: 1 };
	const column: BoardColumn = { id: "review", title: "Review", cards: [card] };
	const selection: CardSelection = { card, column, allColumns: [column] };
	const render = (canUseCurrentBoard: boolean) =>
		act(() =>
			root.render(
				<TooltipProvider>
					<CardActionsProvider
						stable={{
							taskCardScope: {
								currentProjectId: "project",
								canUseCurrentBoard,
								canPrepareRenderer: true,
								removingProjectId: null,
							},
							onTogglePinTask: mutate,
							onStartTask: mutate,
						}}
						reactive={{ moveToTrashLoadingById: {}, isLlmGenerationDisabled: false }}
					>
						<ColumnContextPanel
							selection={selection}
							taskSessions={{}}
							onCardSelect={select}
							onCardDoubleClick={open}
							onCreateTask={mutate}
						/>
					</CardActionsProvider>
				</TooltipProvider>,
			),
		);
	render(false);
	const preview = container.querySelector<HTMLElement>('[data-task-id="draft"]')!;
	expect(preview.textContent).toContain("Draft task");
	expect(preview.querySelector("button")).toBeNull();
	const create = container.querySelector<HTMLButtonElement>('[aria-label="Create task"]')!;
	expect(create.disabled).toBe(true);
	act(() => {
		preview.click();
		preview.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
		create.click();
	});
	expect(select).not.toHaveBeenCalled();
	expect(open).not.toHaveBeenCalled();
	expect(mutate).not.toHaveBeenCalled();

	render(true);
	const trigger = container.querySelector<HTMLButtonElement>("button.kb-compact-task-trigger")!;
	act(() => {
		trigger.click();
		trigger.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
	});
	expect(select).toHaveBeenCalledExactlyOnceWith("draft");
	expect(open).toHaveBeenCalledExactlyOnceWith("draft");
	expect(create.disabled).toBe(false);
});
