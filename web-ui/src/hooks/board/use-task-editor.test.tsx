import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type PreparedTaskCreation, useTaskEditor } from "@/hooks/board/use-task-editor";
import type { SubmitTaskPromptEdit } from "@/hooks/project/use-project-sync";
import type { RuntimeCodexOptions, RuntimePiOptions } from "@/runtime/types";
import { findCardSelection, updateTask } from "@/state/board-state";
import { LocalStorageKey } from "@/storage/local-storage-store";
import { createTestAgentDef } from "@/test-utils/runtime-config-factory";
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
		currentProjectId,
		createTaskBranchOptions: branchOptions,
		defaultTaskBranchRef,
		defaultUseWorktree,
		folderOnly,
		readOnly,
		agentConfig: {
			selectedAgentId: fallbackTaskAgentId,
			agents: (availableTaskAgentIds ?? []).map((id) => createTestAgentDef(id)),
		},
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

async function prepareTask(snapshot: HookSnapshot, keepDialogOpen = false): Promise<BoardCard> {
	const result: { prepared?: PreparedTaskCreation | null } = {};
	await act(async () => {
		result.prepared = snapshot.prepareCreateTaskForLifecycle({ keepDialogOpen });
	});
	if (!result.prepared) throw new Error("Expected a task ready to start");
	return result.prepared.task;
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

	it("uses draft overrides when preparing a task and resets to the latest default", async () => {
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
			return prepareTask(requireSnapshot(snapshot), keepDialogOpen);
		};
		expect((await submit(true)).useWorktree).toBe(false);
		expect(requireSnapshot(snapshot).isInlineTaskCreateOpen).toBe(true);
		expect(requireSnapshot(snapshot).newTaskUseWorktree).toBe(false);
		await act(async () => requireSnapshot(snapshot).setNewTaskUseWorktree(true));
		expect((await submit(true)).useWorktree).toBe(true);
		expect(requireSnapshot(snapshot).newTaskUseWorktree).toBe(false);
		await render(true);
		// Config changes do not replace the current draft, but seed the next one after submission.
		expect((await submit(false)).useWorktree).toBe(false);
		expect(requireSnapshot(snapshot).isInlineTaskCreateOpen).toBe(false);
		expect(requireSnapshot(snapshot).newTaskUseWorktree).toBe(true);
	});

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
			expect((await prepareTask(requireSnapshot(snapshot), true)).useWorktree).toBe(false);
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
		expect((await prepareTask(requireSnapshot(latestSnapshot), true)).codexOptions).toBeUndefined();
		await act(async () =>
			requireSnapshot(latestSnapshot).setNewTaskCodexOptions({ model: "test-model", reasoningEffort: "high" }),
		);
		await act(async () => {
			requireSnapshot(latestSnapshot).setNewTaskCodexOptions(undefined);
			requireSnapshot(latestSnapshot).setNewTaskPrompt("Overrides disabled");
		});
		expect((await prepareTask(requireSnapshot(latestSnapshot), true)).codexOptions).toBeUndefined();
		await act(async () => {
			requireSnapshot(latestSnapshot).setNewTaskCodexOptions({ model: "test-model" });
			requireSnapshot(latestSnapshot).setNewTaskPrompt("Use explicit override");
		});
		expect((await prepareTask(requireSnapshot(latestSnapshot))).codexOptions).toEqual({ model: "test-model" });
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
		expect((await prepareTask(requireSnapshot(latestSnapshot), true)).piOptions).toBeUndefined();
		await act(async () =>
			requireSnapshot(latestSnapshot).setNewTaskPiOptions({ model: { provider: "alpha", id: "test-model" } }),
		);
		await act(async () => {
			requireSnapshot(latestSnapshot).setNewTaskPiOptions(undefined);
			requireSnapshot(latestSnapshot).setNewTaskPrompt("Overrides disabled");
		});
		expect((await prepareTask(requireSnapshot(latestSnapshot), true)).piOptions).toBeUndefined();
		await act(async () => {
			requireSnapshot(latestSnapshot).setNewTaskPiOptions({ model: { provider: "alpha", id: "test-model" } });
			requireSnapshot(latestSnapshot).setNewTaskPrompt("Use explicit override");
		});
		expect((await prepareTask(requireSnapshot(latestSnapshot))).piOptions).toEqual({
			model: { provider: "alpha", id: "test-model" },
		});
		await act(async () => requireSnapshot(latestSnapshot).handleOpenCreateTask());
		expect(requireSnapshot(latestSnapshot).newTaskPiOptions).toBeUndefined();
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

		const prepared = await prepareTask(requireSnapshot(latestSnapshot), true);
		const snapshot = requireSnapshot(latestSnapshot);
		expect(prepared.prompt).toBe("Create another task");
		expect(snapshot.isInlineTaskCreateOpen).toBe(true);
		expect(snapshot.newTaskPrompt).toBe("");
		expect(snapshot.newTaskBranchRef).toBe("main");
		expect(snapshot.board.columns.flatMap(({ cards }) => cards)).toEqual([]);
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

		const prepared = await prepareTask(requireSnapshot(latestSnapshot), true);

		const snapshot = requireSnapshot(latestSnapshot);
		expect(prepared.baseRef).toBe("develop");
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

		const prepared = await prepareTask(requireSnapshot(latestSnapshot), true);

		const snapshot = requireSnapshot(latestSnapshot);
		expect(prepared.agentId).toBe("codex");
		expect(snapshot.newTaskAgentId).toBe("codex");
		expect(prepared.codexOptions).toEqual({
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

			const prepared = await prepareTask(requireSnapshot(latestSnapshot), true);

			const snapshot = requireSnapshot(latestSnapshot);
			expect(prepared.agentId).toBe("codex");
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

	it("keeps Pi in the new-task picker when discovery finds no agents and setup selected Codex", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		window.localStorage.setItem(LocalStorageKey.TaskCreateLastAgentId, "pi");
		await act(async () =>
			root.render(
				<HookHarness
					initialBoard={createBoard()}
					fallbackTaskAgentId="codex"
					availableTaskAgentIds={[]}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			),
		);
		await act(async () => {
			requireSnapshot(latestSnapshot).handleOpenCreateTask();
		});
		expect(requireSnapshot(latestSnapshot).newTaskAgentId).toBe("pi");
		expect(window.localStorage.getItem(LocalStorageKey.TaskCreateLastAgentId)).toBe("pi");
	});

	it("falls back to a runnable agent when the remembered agent is unavailable", async () => {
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
			expect(snapshot.prepareCreateTaskForLifecycle()).toBeNull();
		});
		expect(requireSnapshot(latestSnapshot).board).toEqual(initialBoard);
		expect(requireSnapshot(latestSnapshot).isInlineTaskCreateOpen).toBe(false);
		expect(queueStart).not.toHaveBeenCalled();
		await act(async () => render(false));
		expect(requireSnapshot(latestSnapshot).editingTaskId).toBe("saved-task");
		expect(requireSnapshot(latestSnapshot).editTaskPrompt).toBe("Unsaved revised prompt");
	});

	it("includes attached images in the launch draft and clears the editor", async () => {
		let latestSnapshot: HookSnapshot | null = null;
		await act(async () =>
			root.render(
				<HookHarness
					initialBoard={createBoard()}
					onSnapshot={(snapshot) => {
						latestSnapshot = snapshot;
					}}
				/>,
			),
		);
		await act(async () => requireSnapshot(latestSnapshot).handleOpenCreateTask());
		const image = { id: "img-1", data: "abc123", mimeType: "image/png" } as const;
		await act(async () => {
			requireSnapshot(latestSnapshot).setNewTaskPrompt("Inspect this image");
			requireSnapshot(latestSnapshot).setNewTaskImages([image]);
		});
		const prepared = await prepareTask(requireSnapshot(latestSnapshot));
		expect(prepared.images).toEqual([image]);
		expect(requireSnapshot(latestSnapshot).newTaskImages).toEqual([]);
	});
});
