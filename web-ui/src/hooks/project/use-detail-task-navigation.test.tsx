import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createInitialBoardData } from "@/data/board-data";
import {
	type UseDetailTaskNavigationResult,
	useDetailTaskNavigation,
} from "@/hooks/project/use-detail-task-navigation";
import type { BoardData } from "@/types";
import { buildProjectPathname } from "@/utils/app-utils";

interface HookInput {
	board: BoardData;
	currentProjectId: string | null;
	boardProjectId: string | null;
	hasReceivedSnapshot: boolean;
	isProjectMetadataPending: boolean;
	isTaskDestinationPending?: boolean;
	navigationProjectId?: string | null;
}

function createBoardWithTask(taskId: string): BoardData {
	const board = createInitialBoardData();
	const reviewColumn = board.columns.find((column) => column.id === "review");
	if (!reviewColumn) {
		throw new Error("Expected the review column.");
	}
	reviewColumn.cards.push({
		id: taskId,
		title: "Deep-linked task",
		prompt: "Deep-linked task",
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
	});
	return board;
}

function HookHarness({
	input,
	onResult,
}: {
	input: HookInput;
	onResult: (result: UseDetailTaskNavigationResult) => void;
}): null {
	const result = useDetailTaskNavigation(input);
	useEffect(() => {
		onResult(result);
	}, [onResult, result]);
	return null;
}

describe("useDetailTaskNavigation", () => {
	let container: HTMLDivElement;
	let root: Root;
	let latestResult: UseDetailTaskNavigationResult | null;
	let previousActEnvironment: boolean | undefined;
	const onResult = (result: UseDetailTaskNavigationResult): void => {
		latestResult = result;
	};

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		window.history.replaceState(null, "", "/project");
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		latestResult = null;
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		vi.restoreAllMocks();
		window.history.replaceState(null, "", "/");
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	function render(input: HookInput): void {
		act(() => {
			root.render(<HookHarness input={input} onResult={onResult} />);
		});
	}

	it("keeps a history target pending even when a preview contains a matching card", () => {
		const preview = {
			board: createBoardWithTask("task-1"),
			currentProjectId: "project",
			boardProjectId: null,
			hasReceivedSnapshot: true,
			isProjectMetadataPending: false,
		};
		render(preview);
		act(() => {
			window.history.replaceState(null, "", "/project?task=task-1");
			window.dispatchEvent(new PopStateEvent("popstate"));
		});
		expect(latestResult?.selectedTaskId).toBe("task-1");
		expect(latestResult?.selectedCard).toBeNull();
		render({ ...preview, boardProjectId: "project", board: createInitialBoardData() });
		expect(latestResult?.selectedTaskId).toBeNull();
		expect(window.location.search).toBe("");
	});

	it("preserves a task deep link while the initial project hydrates", () => {
		window.history.replaceState(null, "", "/project?task=task-1");
		render({
			board: createInitialBoardData(),
			currentProjectId: null,
			boardProjectId: null,
			hasReceivedSnapshot: false,
			isProjectMetadataPending: false,
		});

		render({
			board: createBoardWithTask("task-1"),
			currentProjectId: "project",
			boardProjectId: "project",
			hasReceivedSnapshot: true,
			isProjectMetadataPending: false,
		});

		expect(latestResult?.selectedTaskId).toBe("task-1");
		expect(latestResult?.selectedCard?.card.id).toBe("task-1");
		expect(window.location.search).toBe("?task=task-1");
	});

	it("keeps a deep link while the global snapshot precedes the project board", () => {
		window.history.replaceState(null, "", "/project?task=task-1");
		render({
			board: createInitialBoardData(),
			currentProjectId: "project",
			boardProjectId: null,
			hasReceivedSnapshot: true,
			isProjectMetadataPending: true,
		});

		expect(latestResult?.selectedTaskId).toBe("task-1");
		expect(window.location.search).toBe("?task=task-1");

		render({
			board: createBoardWithTask("task-1"),
			currentProjectId: "project",
			boardProjectId: "project",
			hasReceivedSnapshot: true,
			isProjectMetadataPending: false,
		});

		expect(latestResult?.selectedCard?.card.id).toBe("task-1");
		expect(window.location.search).toBe("?task=task-1");
	});

	it("clears task selection when switching between resolved projects", () => {
		window.history.replaceState(null, "", "/project-a?task=task-1");
		const board = createBoardWithTask("task-1");
		render({
			board,
			currentProjectId: "project-a",
			boardProjectId: "project-a",
			hasReceivedSnapshot: true,
			isProjectMetadataPending: false,
		});

		render({
			board,
			currentProjectId: "project-b",
			boardProjectId: "project-a",
			hasReceivedSnapshot: true,
			isProjectMetadataPending: true,
		});

		expect(latestResult?.selectedTaskId).toBeNull();
		expect(latestResult?.selectedCard).toBeNull();
		expect(window.location.search).toBe("");
	});

	it("keeps a source chat selected on return without exposing it in the hydrated destination scope", () => {
		window.history.replaceState(null, "", "/first?task=source-task");
		const board = createBoardWithTask("source-task");
		const ready = { board, hasReceivedSnapshot: true, isProjectMetadataPending: false };
		render({ ...ready, currentProjectId: "first", boardProjectId: "first" });
		expect(latestResult?.selectedCard?.card.id).toBe("source-task");
		// The destination's same ID must not impersonate the source selection.
		render({ ...ready, currentProjectId: "second", boardProjectId: "second", isTaskDestinationPending: true });
		expect(latestResult?.selectedTaskId).toBeNull();
		expect(latestResult?.selectedCard).toBeNull();
		expect(window.location.pathname).toBe("/first");
		render({
			...ready,
			currentProjectId: "second",
			navigationProjectId: "first",
			boardProjectId: "first",
			isTaskDestinationPending: true,
		});
		expect(latestResult?.selectedCard).toBeNull();
		render({ ...ready, currentProjectId: "first", boardProjectId: "first" });
		expect(latestResult?.selectedCard?.card.id).toBe("source-task");
		expect(window.location.search).toBe("?task=source-task");
	});

	it("ignores a task-selection setter captured in the previous project", () => {
		const board = createBoardWithTask("same-local-id");
		const nav = { board, hasReceivedSnapshot: true, isProjectMetadataPending: false };
		render({ ...nav, currentProjectId: "first", boardProjectId: "first" });
		act(() => latestResult?.setSelectedTaskId("same-local-id"));
		const staleSetter = latestResult?.setSelectedTaskId;
		render({ ...nav, currentProjectId: "second", boardProjectId: "second" });
		act(() => latestResult?.setSelectedTaskId("same-local-id"));
		act(() => staleSetter?.((previous) => (previous === "same-local-id" ? null : previous)));
		expect(latestResult?.selectedCard?.card.id).toBe("same-local-id");
		expect(window.location.pathname).toBe(buildProjectPathname("second"));
	});

	it.each(["board", "chat"])("pushes one destination URL and Back restores the source %s", async (sourceView) => {
		const source = buildProjectPathname("first");
		const targetPath = buildProjectPathname("second");
		const sourceHasTask = sourceView === "chat";
		const sourceUrl = `${source}?filter=mine${sourceHasTask ? "&task=task-1" : ""}#workspace`;
		window.history.replaceState(null, "", sourceUrl);
		const nav = { board: createBoardWithTask("task-1"), hasReceivedSnapshot: true, isProjectMetadataPending: false };
		render({ ...nav, currentProjectId: "first", boardProjectId: "first" });
		const pushState = vi.spyOn(window.history, "pushState");
		render({ ...nav, currentProjectId: "second", boardProjectId: "second", isTaskDestinationPending: true });
		act(() => latestResult?.setSelectedTaskId("task-1"));
		expect(window.location.pathname).toBe(source);
		render({ ...nav, currentProjectId: "second", boardProjectId: "second" });
		expect(pushState).toHaveBeenCalledExactlyOnceWith(null, "", `${targetPath}?filter=mine&task=task-1#workspace`);
		expect(window.location.href).toContain(`${targetPath}?filter=mine&task=task-1#workspace`);

		await act(async () => {
			await new Promise<void>((resolve) => {
				window.addEventListener("popstate", () => resolve(), { once: true });
				window.history.back();
			});
			root.render(
				<HookHarness onResult={onResult} input={{ ...nav, currentProjectId: "first", boardProjectId: "first" }} />,
			);
		});
		expect(window.location.href).toContain(sourceUrl);
		expect(latestResult?.selectedCard?.card.id ?? null).toBe(sourceHasTask ? "task-1" : null);
	});

	it("replaces the current task URL when opening a different task in the same project", () => {
		window.history.replaceState(null, "", "/project?task=first-task");
		const board = createBoardWithTask("first-task");
		const review = board.columns.find((column) => column.id === "review");
		if (!review?.cards[0]) throw new Error("Expected a review task");
		review.cards.push({ ...review.cards[0], id: "second-task" });
		render({
			board,
			currentProjectId: "project",
			boardProjectId: "project",
			hasReceivedSnapshot: true,
			isProjectMetadataPending: false,
		});
		const historyLength = window.history.length;
		act(() => latestResult?.setSelectedTaskId("second-task"));
		expect(window.history.length).toBe(historyLength);
		expect(window.location.search).toBe("?task=second-task");
	});
});
