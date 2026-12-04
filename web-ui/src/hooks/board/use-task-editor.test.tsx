import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type PreparedTaskCreation, useTaskEditor } from "@/hooks/board/use-task-editor";
import type { SubmitTaskPromptEdit } from "@/hooks/project/use-project-sync";
import type { RuntimeCodexOptions, RuntimePiOptions } from "@/runtime/types";
import { findCardSelection, updateTask } from "@/state/board-state";
import { LocalStorageKey } from "@/storage/local-storage-store";
import type { BoardCard, BoardData, TaskImage } from "@/types";

function createTask(taskId: string, prompt: string, createdAt: number, overrides: Partial<BoardCard> = {}): BoardCard {
	return {
		id: taskId,
		title: null,
		prompt,
		baseRef: "main",
		createdAt,
		updatedAt: createdAt,
		...overrides,
	};
}

function createBoard(tasks: BoardCard[] = []): BoardData {
	return {
		columns: [
			{ id: "review", title: "Review", cards: tasks },
			{ id: "in_progress", title: "In Progress", cards: [] },

			{ id: "trash", title: "Trash", cards: [] },
		],
	};
}

interface HookSnapshot {
	board: BoardData;
	isInlineTaskCreateOpen: boolean;
	newTaskPrompt: string;
	newTaskImages: TaskImage[];
	newTaskAgentId: "claude" | "codex" | "pi";
	newTaskCodexOptions: RuntimeCodexOptions | undefined;
	newTaskPiOptions: RuntimePiOptions | undefined;
	setNewTaskCodexOptions: (value: RuntimeCodexOptions | undefined) => void;
	setNewTaskPiOptions: (value: RuntimePiOptions | undefined) => void;
	newTaskBranchRef: string;
	newTaskUseWorktree: boolean;
	setNewTaskUseWorktree: (value: boolean) => void;
	handleCancelCreateTask: () => void;
	resetTaskEditorState: () => void;
	prepareCreateTaskForLifecycle: (options?: { keepDialogOpen?: boolean }) => PreparedTaskCreation | null;
	editingTaskId: string | null;
	editTaskPrompt: string;
	handleOpenCreateTask: () => void;
	handleCreateTask: (options?: { keepDialogOpen?: boolean }) => string | null;
	handleCreateTasks: (prompts: string[], options?: { keepDialogOpen?: boolean }) => string[];
	setNewTaskPrompt: (value: string) => void;
	setNewTaskImages: (value: TaskImage[]) => void;
	setNewTaskAgentId: (value: "claude" | "codex" | "pi") => void;
	setNewTaskBranchRef: (value: string) => void;
	handleOpenEditTask: (task: BoardCard) => void;
	handleCancelEditTask: () => void;
	handleSaveEditedTask: () => Promise<string | null>;
	handleSaveAndStartEditedTask: () => Promise<void>;
	setEditTaskPrompt: (value: string) => void;
	setEditTaskBaseRef: (value: string) => void;
}

function requireSnapshot(snapshot: HookSnapshot | null): HookSnapshot {
	if (!snapshot) {
		throw new Error("Expected a hook snapshot.");
	}
	return snapshot;
}

function HookHarness({
	initialBoard,
	onSnapshot,
	startAcceptedTaskEdit,
	submitTaskPromptEdit,
	branchOptions = [{ value: "main", label: "main" }],
	defaultTaskBranchRef = "main",
	defaultUseWorktree,
	currentProjectId = "project-1",
	folderOnly = false,
	readOnly = false,
	fallbackTaskAgentId = "claude",
	availableTaskAgentIds = ["claude", "codex", "pi"],
}: {
	initialBoard: BoardData;
	onSnapshot: (snapshot: HookSnapshot) => void;
	startAcceptedTaskEdit?: NonNullable<Parameters<typeof useTaskEditor>[0]["startAcceptedTaskEdit"]>;
	submitTaskPromptEdit?: SubmitTaskPromptEdit;
	branchOptions?: Array<{ value: string; label: string }>;
	defaultTaskBranchRef?: string;
	defaultUseWorktree?: boolean;
	currentProjectId?: string;
	folderOnly?: boolean;
	readOnly?: boolean;
	fallbackTaskAgentId?: "claude" | "codex" | "pi";
	availableTaskAgentIds?: Array<"claude" | "codex" | "pi"> | null;
}): null {
	const [board, setBoard] = useState<BoardData>(initialBoard);
	const [, setSelectedTaskId] = useState<string | null>(null);
	const editor = useTaskEditor({
		board,
		setBoard,
		currentProjectId,
		createTaskBranchOptions: branchOptions,
		defaultTaskBranchRef,
		defaultUseWorktree,
		folderOnly,
		readOnly,
		fallbackTaskAgentId,
		availableTaskAgentIds,
		setSelectedTaskId,
		startAcceptedTaskEdit,
		submitTaskPromptEdit:
			submitTaskPromptEdit ??
			(async ({ taskId, prompt, images }) => {
				setBoard((current) => {
					const selection = findCardSelection(current, taskId);
					if (!selection) return current;
					return updateTask(current, taskId, { prompt, images, baseRef: selection.card.baseRef }).board;
				});
				return 7;
			}),
	});

	useEffect(() => {
		onSnapshot({
			board,
			isInlineTaskCreateOpen: editor.isInlineTaskCreateOpen,
			newTaskPrompt: editor.newTaskPrompt,
			newTaskImages: editor.newTaskImages,
			newTaskAgentId: editor.newTaskAgentId,
			newTaskCodexOptions: editor.newTaskCodexOptions,
			newTaskPiOptions: editor.newTaskPiOptions,
			setNewTaskCodexOptions: editor.setNewTaskCodexOptions,
			setNewTaskPiOptions: editor.setNewTaskPiOptions,
			newTaskBranchRef: editor.newTaskBranchRef,
			newTaskUseWorktree: editor.newTaskUseWorktree,
			setNewTaskUseWorktree: editor.setNewTaskUseWorktree,
			handleCancelCreateTask: editor.handleCancelCreateTask,
			resetTaskEditorState: editor.resetTaskEditorState,
			prepareCreateTaskForLifecycle: editor.prepareCreateTaskForLifecycle,
			editingTaskId: editor.editingTaskId,
			editTaskPrompt: editor.editTaskPrompt,
			handleOpenCreateTask: editor.handleOpenCreateTask,
			handleCreateTask: editor.handleCreateTask,
			handleCreateTasks: editor.handleCreateTasks,
			setNewTaskPrompt: editor.setNewTaskPrompt,
			setNewTaskImages: editor.setNewTaskImages,
			setNewTaskAgentId: editor.setNewTaskAgentId,
			setNewTaskBranchRef: editor.setNewTaskBranchRef,
			handleOpenEditTask: editor.handleOpenEditTask,
			handleCancelEditTask: editor.handleCancelEditTask,
			handleSaveEditedTask: editor.handleSaveEditedTask,
			handleSaveAndStartEditedTask: editor.handleSaveAndStartEditedTask,
			setEditTaskPrompt: editor.setEditTaskPrompt,
			setEditTaskBaseRef: editor.setEditTaskBaseRef,
		});
	}, [
		board,
		editor.handleCreateTask,
		editor.handleCreateTasks,
		editor.handleOpenCreateTask,
		editor.editTaskPrompt,
		editor.editingTaskId,
		editor.handleOpenEditTask,
		editor.handleCancelEditTask,
		editor.handleSaveEditedTask,
		editor.handleSaveAndStartEditedTask,
		editor.isInlineTaskCreateOpen,
		editor.newTaskPrompt,
		editor.newTaskImages,
		editor.newTaskAgentId,
		editor.newTaskCodexOptions,
		editor.newTaskPiOptions,
		editor.setNewTaskCodexOptions,
		editor.setNewTaskPiOptions,
		editor.newTaskBranchRef,
		editor.newTaskUseWorktree,
		editor.setNewTaskUseWorktree,
		editor.handleCancelCreateTask,
		editor.resetTaskEditorState,
		editor.prepareCreateTaskForLifecycle,
		editor.setEditTaskPrompt,
		editor.setNewTaskAgentId,
		editor.setNewTaskBranchRef,
		editor.setNewTaskImages,
		editor.setNewTaskPrompt,
		onSnapshot,
	]);

	return null;
}

describe("useTaskEditor", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		window.localStorage.clear();
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
		window.localStorage.clear();
	});

	it.each([false, true, undefined])(
		"seeds the worktree default %s at initialization and open",
		async (defaultUseWorktree) => {
			let snapshot: HookSnapshot | null = null;
			await act(async () =>
				root.render(
					<HookHarness
						initialBoard={createBoard()}
						defaultUseWorktree={defaultUseWorktree}
						onSnapshot={(next) => {
							snapshot = next;
						}}
					/>,
				),
			);
			expect(requireSnapshot(snapshot).newTaskUseWorktree).toBe(defaultUseWorktree ?? true);
			await act(async () => requireSnapshot(snapshot).setNewTaskUseWorktree(!(defaultUseWorktree ?? true)));
			await act(async () => requireSnapshot(snapshot).handleOpenCreateTask());
			expect(requireSnapshot(snapshot).newTaskUseWorktree).toBe(defaultUseWorktree ?? true);
		},
	);

	it("keeps a manual worktree choice on config refresh and uses the latest default on cancel and reopen", async () => {
		let snapshot: HookSnapshot | null = null;
		const render = async (defaultUseWorktree: boolean) =>
			act(async () =>
				root.render(
					<HookHarness
						initialBoard={createBoard()}
						defaultUseWorktree={defaultUseWorktree}
						onSnapshot={(next) => {
							snapshot = next;
						}}
					/>,
				),
			);
		await render(false);
		await act(async () => requireSnapshot(snapshot).handleOpenCreateTask());
		await act(async () => requireSnapshot(snapshot).setNewTaskUseWorktree(true));
		await render(false);
		expect(requireSnapshot(snapshot).newTaskUseWorktree).toBe(true);
		await render(true);
		await act(async () => requireSnapshot(snapshot).setNewTaskUseWorktree(false));
		await render(true);
		expect(requireSnapshot(snapshot).newTaskUseWorktree).toBe(false);
		await act(async () => requireSnapshot(snapshot).handleCancelCreateTask());
		expect(requireSnapshot(snapshot).newTaskUseWorktree).toBe(true);
		await render(false);
		await act(async () => requireSnapshot(snapshot).handleOpenCreateTask());
		expect(requireSnapshot(snapshot).newTaskUseWorktree).toBe(false);
	});

	it.each(["single", "bulk", "lifecycle"] as const)(
		"uses draft overrides for %s creation and resets to the latest default",
		async (mode) => {
			let snapshot: HookSnapshot | null = null;
			const render = async (defaultUseWorktree: boolean) =>
				act(async () =>
					root.render(
						<HookHarness
							initialBoard={createBoard()}
							defaultUseWorktree={defaultUseWorktree}
							onSnapshot={(next) => {
								snapshot = next;
							}}
						/>,
					),
				);
			await render(false);
			await act(async () => requireSnapshot(snapshot).handleOpenCreateTask());
			const submit = async (keepDialogOpen: boolean) => {
				await act(async () => requireSnapshot(snapshot).setNewTaskPrompt("New task"));
				let tasks: BoardCard[] = [];
				let createdTaskIds: Array<string | null> = [];
				await act(async () => {
					const editor = requireSnapshot(snapshot);
					if (mode === "lifecycle") {
						const prepared = editor.prepareCreateTaskForLifecycle({ keepDialogOpen });
						tasks = prepared ? [prepared.task] : [];
					} else {
						createdTaskIds =
							mode === "single"
								? [editor.handleCreateTask({ keepDialogOpen })]
								: editor.handleCreateTasks(["One", "Two"], { keepDialogOpen });
					}
				});
				if (mode !== "lifecycle") {
					const createdIds = new Set(createdTaskIds);
					tasks = requireSnapshot(snapshot)
						.board.columns.flatMap((column) => column.cards)
						.filter((task) => createdIds.has(task.id));
				}
				expect(tasks).toHaveLength(mode === "bulk" ? 2 : 1);
				return tasks;
			};
			// An untouched draft submits the false project default through every creation path.
			expect((await submit(true)).every((task) => task.useWorktree === false)).toBe(true);
			expect(requireSnapshot(snapshot).isInlineTaskCreateOpen).toBe(true);
			expect(requireSnapshot(snapshot).newTaskUseWorktree).toBe(false);
			await act(async () => requireSnapshot(snapshot).setNewTaskUseWorktree(true));
			expect((await submit(true)).every((task) => task.useWorktree === true)).toBe(true);
			expect(requireSnapshot(snapshot).newTaskUseWorktree).toBe(false);
			await render(true);
			// Config changes do not replace the current draft, but seed the next one after submission.
			expect((await submit(false)).every((task) => task.useWorktree === false)).toBe(true);
			expect(requireSnapshot(snapshot).isInlineTaskCreateOpen).toBe(false);
			expect(requireSnapshot(snapshot).newTaskUseWorktree).toBe(true);
		},
	);

	it("seeds the new project's default on workflow reset without changing existing tasks", async () => {
		let snapshot: HookSnapshot | null = null;
		const isolatedTask = createTask("isolated", "Isolated", 1, { useWorktree: true });
		const tasks = [isolatedTask, createTask("shared", "Shared", 2, { useWorktree: false })];
		const render = async (currentProjectId: string, defaultUseWorktree: boolean) =>
			act(async () =>
				root.render(
					<HookHarness
						initialBoard={createBoard(tasks)}
						currentProjectId={currentProjectId}
						defaultUseWorktree={defaultUseWorktree}
						onSnapshot={(next) => {
							snapshot = next;
						}}
					/>,
				),
			);
		await render("project-1", true);
		await act(async () => requireSnapshot(snapshot).handleOpenCreateTask());
		await render("project-2", false);
		await act(async () => requireSnapshot(snapshot).resetTaskEditorState());
		expect(requireSnapshot(snapshot).isInlineTaskCreateOpen).toBe(false);
		expect(requireSnapshot(snapshot).newTaskUseWorktree).toBe(false);
		await act(async () => requireSnapshot(snapshot).handleOpenCreateTask());
		expect(requireSnapshot(snapshot).newTaskUseWorktree).toBe(false);
		await act(async () => requireSnapshot(snapshot).handleOpenEditTask(isolatedTask));
		await act(async () => requireSnapshot(snapshot).setEditTaskPrompt("Updated isolated"));
		await act(async () => requireSnapshot(snapshot).handleSaveEditedTask());
		expect(requireSnapshot(snapshot).board.columns[0]?.cards).toMatchObject([
			{ id: "isolated", prompt: "Updated isolated", useWorktree: true },
			{ id: "shared", useWorktree: false },
		]);
	});

	it.each([false, true, undefined])(
		"forces folder-only creation off for default %s and manual overrides",
		async (defaultUseWorktree) => {
			let snapshot: HookSnapshot | null = null;
			await act(async () =>
				root.render(
					<HookHarness
						initialBoard={createBoard()}
						defaultUseWorktree={defaultUseWorktree}
						folderOnly
						branchOptions={[]}
						defaultTaskBranchRef=""
						onSnapshot={(next) => {
							snapshot = next;
						}}
					/>,
				),
			);
			expect(requireSnapshot(snapshot).newTaskUseWorktree).toBe(false);
			await act(async () => requireSnapshot(snapshot).handleOpenCreateTask());
			await act(async () => {
				requireSnapshot(snapshot).setNewTaskUseWorktree(true);
				requireSnapshot(snapshot).setNewTaskPrompt("Folder task");
			});
			expect(requireSnapshot(snapshot).newTaskUseWorktree).toBe(false);
			await act(async () => requireSnapshot(snapshot).handleCreateTask({ keepDialogOpen: true }));
			expect(requireSnapshot(snapshot).board.columns[0]?.cards[0]?.useWorktree).toBe(false);
			expect(requireSnapshot(snapshot).newTaskUseWorktree).toBe(false);
		},
	);

	it("saves and starts an older isolated task in folder mode after branch options disappear", async () => {
		let snapshot: HookSnapshot | null = null;
		const task = createTask("converted", "Before", 1, { useWorktree: true });
		const startAcceptedTaskEdit = vi.fn();
		await act(async () =>
			root.render(
				<HookHarness
					initialBoard={createBoard([task])}
					folderOnly
					branchOptions={[]}
					defaultTaskBranchRef=""
					startAcceptedTaskEdit={startAcceptedTaskEdit}
					onSnapshot={(next) => {
						snapshot = next;
					}}
				/>,
			),
		);
		await act(async () => requireSnapshot(snapshot).handleOpenEditTask(task));
		await act(async () => requireSnapshot(snapshot).setEditTaskPrompt("After"));
		await act(async () => requireSnapshot(snapshot).handleSaveAndStartEditedTask());
		expect(requireSnapshot(snapshot).board.columns[0]?.cards[0]).toMatchObject({
			prompt: "After",
			baseRef: "main",
			useWorktree: true,
		});
		expect(startAcceptedTaskEdit).toHaveBeenCalledWith(
			{ projectId: "project-1", taskId: task.id, taskCreatedAt: 1 },
			7,
		);
	});

	it("inherits Codex settings by default and after overrides are disabled or the dialog is reopened", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		await act(async () =>
			root.render(
				<HookHarness
					initialBoard={createBoard()}
					fallbackTaskAgentId="codex"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			),
		);
		await act(async () => requireSnapshot(latestSnapshot).handleOpenCreateTask());
		expect(requireSnapshot(latestSnapshot).newTaskCodexOptions).toBeUndefined();
		await act(async () => requireSnapshot(latestSnapshot).setNewTaskPrompt("Use configured settings"));
		await act(async () => requireSnapshot(latestSnapshot).handleCreateTask({ keepDialogOpen: true }));
		expect(requireSnapshot(latestSnapshot).board.columns[0]?.cards[0]?.codexOptions).toBeUndefined();
		await act(async () =>
			requireSnapshot(latestSnapshot).setNewTaskCodexOptions({ model: "test-model", reasoningEffort: "high" }),
		);
		await act(async () => {
			requireSnapshot(latestSnapshot).setNewTaskCodexOptions(undefined);
			requireSnapshot(latestSnapshot).setNewTaskPrompt("Overrides disabled");
		});
		await act(async () => requireSnapshot(latestSnapshot).handleCreateTask({ keepDialogOpen: true }));
		expect(requireSnapshot(latestSnapshot).board.columns[0]?.cards[0]?.codexOptions).toBeUndefined();
		await act(async () => {
			requireSnapshot(latestSnapshot).setNewTaskCodexOptions({ model: "test-model" });
			requireSnapshot(latestSnapshot).setNewTaskPrompt("Use explicit override");
		});
		await act(async () => requireSnapshot(latestSnapshot).handleCreateTask());
		expect(requireSnapshot(latestSnapshot).board.columns[0]?.cards[0]?.codexOptions).toEqual({ model: "test-model" });
		await act(async () => requireSnapshot(latestSnapshot).handleOpenCreateTask());
		expect(requireSnapshot(latestSnapshot).newTaskCodexOptions).toBeUndefined();
	});

	it("inherits Pi settings by default and after overrides are disabled or the dialog is reopened", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		await act(async () =>
			root.render(
				<HookHarness
					initialBoard={createBoard()}
					fallbackTaskAgentId="pi"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			),
		);
		await act(async () => requireSnapshot(latestSnapshot).handleOpenCreateTask());
		expect(requireSnapshot(latestSnapshot).newTaskPiOptions).toBeUndefined();
		await act(async () => requireSnapshot(latestSnapshot).setNewTaskPrompt("Use configured settings"));
		await act(async () => requireSnapshot(latestSnapshot).handleCreateTask({ keepDialogOpen: true }));
		expect(requireSnapshot(latestSnapshot).board.columns[0]?.cards[0]?.piOptions).toBeUndefined();
		await act(async () =>
			requireSnapshot(latestSnapshot).setNewTaskPiOptions({ model: { provider: "alpha", id: "test-model" } }),
		);
		await act(async () => {
			requireSnapshot(latestSnapshot).setNewTaskPiOptions(undefined);
			requireSnapshot(latestSnapshot).setNewTaskPrompt("Overrides disabled");
		});
		await act(async () => requireSnapshot(latestSnapshot).handleCreateTask({ keepDialogOpen: true }));
		expect(requireSnapshot(latestSnapshot).board.columns[0]?.cards[0]?.piOptions).toBeUndefined();
		await act(async () => {
			requireSnapshot(latestSnapshot).setNewTaskPiOptions({ model: { provider: "alpha", id: "test-model" } });
			requireSnapshot(latestSnapshot).setNewTaskPrompt("Use explicit override");
		});
		await act(async () => requireSnapshot(latestSnapshot).handleCreateTask());
		expect(requireSnapshot(latestSnapshot).board.columns[0]?.cards[0]?.piOptions).toEqual({
			model: { provider: "alpha", id: "test-model" },
		});
		await act(async () => requireSnapshot(latestSnapshot).handleOpenCreateTask());
		expect(requireSnapshot(latestSnapshot).newTaskPiOptions).toBeUndefined();
		await act(async () =>
			requireSnapshot(latestSnapshot).setNewTaskPiOptions({ model: { provider: "beta", id: "other" } }),
		);
		await act(async () =>
			requireSnapshot(latestSnapshot).handleCreateTasks(["First Pi", "Second Pi"], { keepDialogOpen: true }),
		);
		expect(
			requireSnapshot(latestSnapshot)
				.board.columns[0]?.cards.slice(0, 2)
				.map((task) => task.piOptions),
		).toEqual([{ model: { provider: "beta", id: "other" } }, { model: { provider: "beta", id: "other" } }]);
		expect(requireSnapshot(latestSnapshot).newTaskPiOptions).toEqual({ model: { provider: "beta", id: "other" } });
	});

	it("opens the saved prompt editor even when a Review task already has a workspace", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const task = createTask("review", "Saved prompt", 1, { workingDirectory: "/workspace" });
		await act(async () =>
			root.render(
				<HookHarness
					initialBoard={createBoard([task])}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			),
		);
		await act(async () => requireSnapshot(latestSnapshot).handleOpenEditTask(task));
		expect(requireSnapshot(latestSnapshot).editingTaskId).toBe(task.id);
	});

	it("does not switch to Create until the open edit is saved or cancelled", async () => {
		const task = createTask("task-1", "Initial prompt", 1);
		let snapshot: HookSnapshot | null = null;
		await act(async () =>
			root.render(
				<HookHarness
					initialBoard={createBoard([task])}
					onSnapshot={(value) => {
						snapshot = value;
					}}
				/>,
			),
		);
		await act(async () => requireSnapshot(snapshot).handleOpenEditTask(task));
		await act(async () => requireSnapshot(snapshot).setEditTaskPrompt("Unsaved prompt"));
		await act(async () => requireSnapshot(snapshot).handleOpenCreateTask());
		expect(requireSnapshot(snapshot)).toMatchObject({
			isInlineTaskCreateOpen: false,
			editingTaskId: task.id,
			editTaskPrompt: "Unsaved prompt",
		});
		await act(async () => requireSnapshot(snapshot).handleCancelEditTask());
		await act(async () => requireSnapshot(snapshot).handleOpenCreateTask());
		expect(requireSnapshot(snapshot).isInlineTaskCreateOpen).toBe(true);
	});

	it("returns the edited task id when saving a task", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const initialBoard = createBoard([createTask("task-1", "Initial prompt", 1)]);

		await act(async () => {
			root.render(
				<HookHarness
					initialBoard={initialBoard}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		const initialSnapshot = requireSnapshot(latestSnapshot);
		const task = initialSnapshot.board.columns[0]?.cards[0];
		if (!task) {
			throw new Error("Expected a backlog task.");
		}

		await act(async () => {
			initialSnapshot.handleOpenEditTask(task);
		});

		requireSnapshot(latestSnapshot);

		await act(async () => {
			latestSnapshot?.setEditTaskPrompt("Updated prompt");
		});

		let savedTaskId: string | null = null;
		await act(async () => {
			savedTaskId = await requireSnapshot(latestSnapshot).handleSaveEditedTask();
		});

		expect(savedTaskId).toBe("task-1");
		expect(requireSnapshot(latestSnapshot).editingTaskId).toBeNull();
		expect(requireSnapshot(latestSnapshot).board.columns[0]?.cards[0]?.prompt).toBe("Updated prompt");
	});

	it.each(["accepted", "rejected", "project switched", "draft changed"] as const)(
		"waits for an exact receipt and only starts a still-current accepted draft (%s)",
		async (outcome) => {
			let latestSnapshot: HookSnapshot | null = null;
			const startAcceptedTaskEdit = vi.fn();
			let resolve: (revision: number | null) => void = () => {
				throw new Error("Missing edit receipt resolver");
			};
			const receipt = new Promise<number | null>((settle) => {
				resolve = settle;
			});
			const submitTaskPromptEdit = vi.fn<SubmitTaskPromptEdit>(() => receipt);
			const task = createTask("task-1", "Initial prompt", 1);
			const initialBoard = createBoard([task]);
			const onSnapshot = (snapshot: HookSnapshot) => {
				latestSnapshot = snapshot;
			};
			const render = (currentProjectId: string) =>
				root.render(
					<HookHarness
						initialBoard={initialBoard}
						currentProjectId={currentProjectId}
						startAcceptedTaskEdit={startAcceptedTaskEdit}
						submitTaskPromptEdit={submitTaskPromptEdit}
						onSnapshot={onSnapshot}
					/>,
				);
			await act(async () => render("project-1"));
			await act(async () => requireSnapshot(latestSnapshot).handleOpenEditTask(task));
			await act(async () => {
				const editor = requireSnapshot(latestSnapshot);
				editor.setEditTaskPrompt("Updated prompt");
				if (outcome === "draft changed") editor.setEditTaskBaseRef("feature-a");
			});
			let save: Promise<void> | undefined;
			await act(async () => {
				save = requireSnapshot(latestSnapshot).handleSaveAndStartEditedTask();
			});
			const edit = { projectId: "project-1", taskId: task.id, taskCreatedAt: task.createdAt };
			expect(submitTaskPromptEdit).toHaveBeenCalledWith({
				...edit,
				prompt: "Updated prompt",
				images: [],
				...(outcome === "draft changed" ? { baseRefChange: { expected: "main", value: "feature-a" } } : {}),
			});
			expect(startAcceptedTaskEdit).not.toHaveBeenCalled();
			if (outcome === "project switched") await act(async () => render("project-2"));
			if (outcome === "draft changed")
				await act(async () => {
					const editor = requireSnapshot(latestSnapshot);
					editor.setEditTaskPrompt("Newer draft");
					editor.setEditTaskBaseRef("feature-b");
				});
			await act(async () => {
				resolve(outcome === "rejected" ? null : 11);
				await save;
			});
			if (outcome === "accepted") expect(startAcceptedTaskEdit).toHaveBeenCalledExactlyOnceWith(edit, 11);
			else expect(startAcceptedTaskEdit).not.toHaveBeenCalled();
			if (outcome === "rejected") expect(requireSnapshot(latestSnapshot).editTaskPrompt).toBe("Updated prompt");
			if (outcome === "draft changed") {
				await act(async () => {
					await requireSnapshot(latestSnapshot).handleSaveEditedTask();
				});
				expect(submitTaskPromptEdit).toHaveBeenLastCalledWith({
					...edit,
					prompt: "Newer draft",
					images: [],
					baseRefChange: { expected: "feature-a", value: "feature-b" },
				});
			}
		},
	);

	it("keeps the create dialog open when requested after creating a task", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					initialBoard={createBoard()}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		await act(async () => {
			requireSnapshot(latestSnapshot).handleOpenCreateTask();
		});

		await act(async () => {});

		await act(async () => {
			requireSnapshot(latestSnapshot).setNewTaskPrompt("Create another task");
		});

		await act(async () => {});
		expect(requireSnapshot(latestSnapshot).newTaskPrompt).toBe("Create another task");
		expect(requireSnapshot(latestSnapshot).newTaskBranchRef).toBe("main");

		let createdTaskId: string | null = null;
		await act(async () => {
			createdTaskId = requireSnapshot(latestSnapshot).handleCreateTask({ keepDialogOpen: true });
		});

		const snapshot = requireSnapshot(latestSnapshot);
		expect(createdTaskId).toBeTruthy();
		expect(snapshot.isInlineTaskCreateOpen).toBe(true);
		expect(snapshot.newTaskPrompt).toBe("");
		expect(snapshot.newTaskBranchRef).toBe("main");
		expect(snapshot.board.columns[0]?.cards.some((card) => card.prompt === "Create another task")).toBe(true);
	});

	it("resets the create dialog base ref back to the default instead of remembering the last used branch", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					initialBoard={createBoard()}
					branchOptions={[
						{ value: "main", label: "main" },
						{ value: "develop", label: "develop" },
					]}
					defaultTaskBranchRef="main"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		await act(async () => {
			requireSnapshot(latestSnapshot).handleOpenCreateTask();
		});

		await act(async () => {
			requireSnapshot(latestSnapshot).setNewTaskPrompt("Create from develop");
			requireSnapshot(latestSnapshot).setNewTaskBranchRef("develop");
		});

		await act(async () => {
			requireSnapshot(latestSnapshot).handleCreateTask({ keepDialogOpen: true });
		});

		const snapshot = requireSnapshot(latestSnapshot);
		expect(snapshot.board.columns[0]?.cards[0]?.baseRef).toBe("develop");
		expect(snapshot.newTaskBranchRef).toBe("main");
	});

	it("persists the selected agent on created tasks and remembers it for the next task", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					initialBoard={createBoard()}
					fallbackTaskAgentId="claude"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		await act(async () => {
			requireSnapshot(latestSnapshot).handleOpenCreateTask();
		});

		await act(async () => {
			requireSnapshot(latestSnapshot).setNewTaskPrompt("Use Codex for this");
			requireSnapshot(latestSnapshot).setNewTaskCodexOptions({ model: "test-model", reasoningEffort: "high" });
			requireSnapshot(latestSnapshot).setNewTaskAgentId("codex");
		});

		await act(async () => {
			requireSnapshot(latestSnapshot).handleCreateTask({ keepDialogOpen: true });
		});

		const snapshot = requireSnapshot(latestSnapshot);
		expect(snapshot.board.columns[0]?.cards[0]?.agentId).toBe("codex");
		expect(snapshot.newTaskAgentId).toBe("codex");
		expect(snapshot.board.columns[0]?.cards[0]?.codexOptions).toEqual({
			model: "test-model",
			reasoningEffort: "high",
		});
		expect(snapshot.newTaskCodexOptions).toEqual({ model: "test-model", reasoningEffort: "high" });
		expect(window.localStorage.getItem(LocalStorageKey.TaskCreateLastAgentId)).toBe("codex");
	});

	it("remembers the selected agent in session when localStorage writes fail", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		const unavailableLocalStorage: Storage = {
			clear: vi.fn(),
			getItem: vi.fn(() => null),
			key: vi.fn(() => null),
			length: 0,
			removeItem: vi.fn(),
			setItem: vi.fn(() => {
				throw new Error("localStorage unavailable");
			}),
		};
		const localStorageSpy = vi.spyOn(window, "localStorage", "get").mockReturnValue(unavailableLocalStorage);

		try {
			await act(async () => {
				root.render(
					<HookHarness
						initialBoard={createBoard()}
						fallbackTaskAgentId="claude"
						onSnapshot={(snapshot) => {
							latestSnapshot = snapshot;
						}}
					/>,
				);
			});

			await act(async () => {
				requireSnapshot(latestSnapshot).handleOpenCreateTask();
			});

			await act(async () => {
				requireSnapshot(latestSnapshot).setNewTaskPrompt("Use Codex without storage");
				requireSnapshot(latestSnapshot).setNewTaskAgentId("codex");
			});

			await act(async () => {
				requireSnapshot(latestSnapshot).handleCreateTask({ keepDialogOpen: true });
			});

			const snapshot = requireSnapshot(latestSnapshot);
			expect(snapshot.board.columns[0]?.cards[0]?.agentId).toBe("codex");
			expect(snapshot.newTaskAgentId).toBe("codex");
			expect(unavailableLocalStorage.setItem).toHaveBeenCalledWith(LocalStorageKey.TaskCreateLastAgentId, "codex");
			expect(unavailableLocalStorage.getItem(LocalStorageKey.TaskCreateLastAgentId)).toBeNull();
		} finally {
			localStorageSpy.mockRestore();
		}
	});

	it("uses the remembered agent when opening the create dialog", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		window.localStorage.setItem(LocalStorageKey.TaskCreateLastAgentId, "codex");

		await act(async () => {
			root.render(
				<HookHarness
					initialBoard={createBoard()}
					fallbackTaskAgentId="claude"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		await act(async () => {
			requireSnapshot(latestSnapshot).handleOpenCreateTask();
		});

		expect(requireSnapshot(latestSnapshot).newTaskAgentId).toBe("codex");
	});

	it("reads the remembered agent from storage when opening the create dialog", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					initialBoard={createBoard()}
					fallbackTaskAgentId="claude"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		window.localStorage.setItem(LocalStorageKey.TaskCreateLastAgentId, "codex");

		await act(async () => {
			requireSnapshot(latestSnapshot).handleOpenCreateTask();
		});

		expect(requireSnapshot(latestSnapshot).newTaskAgentId).toBe("codex");
	});

	it("does not store the fallback agent as last used before selection", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					initialBoard={createBoard()}
					fallbackTaskAgentId="claude"
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		await act(async () => {
			requireSnapshot(latestSnapshot).handleOpenCreateTask();
		});

		expect(requireSnapshot(latestSnapshot).newTaskAgentId).toBe("claude");
		expect(window.localStorage.getItem(LocalStorageKey.TaskCreateLastAgentId)).toBeNull();
	});

	it("falls back to the fallback agent when the remembered agent is unavailable", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		window.localStorage.setItem(LocalStorageKey.TaskCreateLastAgentId, "codex");

		await act(async () => {
			root.render(
				<HookHarness
					initialBoard={createBoard()}
					fallbackTaskAgentId="claude"
					availableTaskAgentIds={["claude"]}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		await act(async () => {
			requireSnapshot(latestSnapshot).handleOpenCreateTask();
		});

		expect(requireSnapshot(latestSnapshot).newTaskAgentId).toBe("claude");
	});

	it("preserves a draft without saving or starting tasks when its project becomes read-only", async () => {
		const task = createTask("saved-task", "Original prompt", 1);
		const initialBoard = createBoard([task]);
		const queueStart = vi.fn();
		let latestSnapshot: HookSnapshot | null = null;
		const onSnapshot = (snapshot: HookSnapshot) => {
			latestSnapshot = snapshot;
		};
		const render = (readOnly: boolean) =>
			root.render(
				<HookHarness
					initialBoard={initialBoard}
					onSnapshot={onSnapshot}
					startAcceptedTaskEdit={queueStart}
					readOnly={readOnly}
				/>,
			);
		await act(async () => render(false));
		await act(async () => requireSnapshot(latestSnapshot).handleOpenEditTask(task));
		await act(async () => requireSnapshot(latestSnapshot).setEditTaskPrompt("Unsaved revised prompt"));
		await act(async () => render(true));
		expect(requireSnapshot(latestSnapshot).editingTaskId).toBeNull();
		await act(async () => {
			const snapshot = requireSnapshot(latestSnapshot);
			expect(await snapshot.handleSaveEditedTask()).toBeNull();
			await snapshot.handleSaveAndStartEditedTask();
			snapshot.handleOpenCreateTask();
			expect(snapshot.handleCreateTask()).toBeNull();
			expect(snapshot.handleCreateTasks(["Another task"])).toEqual([]);
		});
		expect(requireSnapshot(latestSnapshot).board).toEqual(initialBoard);
		expect(requireSnapshot(latestSnapshot).isInlineTaskCreateOpen).toBe(false);
		expect(queueStart).not.toHaveBeenCalled();
		await act(async () => render(false));
		expect(requireSnapshot(latestSnapshot).editingTaskId).toBe("saved-task");
		expect(requireSnapshot(latestSnapshot).editTaskPrompt).toBe("Unsaved revised prompt");
	});

	it("copies attached images to each split task and clears the draft images", async () => {
		let latestSnapshot: HookSnapshot | null = null;

		await act(async () => {
			root.render(
				<HookHarness
					initialBoard={createBoard()}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			);
		});

		await act(async () => {
			requireSnapshot(latestSnapshot).handleOpenCreateTask();
		});

		await act(async () => {
			latestSnapshot?.setNewTaskImages([
				{
					id: "img-1",
					data: "abc123",
					mimeType: "image/png",
				},
			]);
		});

		let createdTaskIds: string[] = [];
		await act(async () => {
			createdTaskIds = latestSnapshot?.handleCreateTasks(["First task", "Second task"]) ?? [];
		});

		expect(createdTaskIds).toHaveLength(2);
		const savedCards = requireSnapshot(latestSnapshot).board.columns[0]?.cards ?? [];
		expect(savedCards).toHaveLength(2);
		expect(savedCards.map((card) => card.images)).toEqual([
			[
				{
					id: "img-1",
					data: "abc123",
					mimeType: "image/png",
				},
			],
			[
				{
					id: "img-1",
					data: "abc123",
					mimeType: "image/png",
				},
			],
		]);
		expect(requireSnapshot(latestSnapshot).newTaskImages).toEqual([]);
	});
});
