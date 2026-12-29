import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskCreateDialog } from "@/components/task/task-create-dialog";
import { createTestAgentDef, createTestRuntimeConfigResponse } from "@/test-utils/runtime-config-factory";
import { createTestProjectStateResponse } from "@/test-utils/task-session-factory";
import * as importService from "./background-task-creation";
import { useTaskCreationDestination } from "./use-task-creation-destination";

const f = vi.hoisted(() => ({
	projects: [
		{ id: "here", name: "Here", path: "/here" },
		{ id: "there", name: "There", path: "/there" },
		{ id: "folder", name: "Folder", path: "/folder" },
	],
	editor: {
		isInlineTaskCreateOpen: true,
		newTaskAgentId: "codex",
		newTaskCodexOptions: { model: "original-only" },
		newTaskImages: [],
		newTaskPrompt: "Write checks",
		handleCancelCreateTask: vi.fn(),
	},
	flush: vi.fn(),
	read: vi.fn(),
	config: vi.fn(),
	openTask: vi.fn(),
	toast: vi.fn(),
	failure: vi.fn(),
}));
vi.mock("@/providers/project-provider", () => ({
	useProjectNavigationContext: () => ({ currentProjectId: "here", projects: f.projects }),
	useProjectSyncContext: () => ({ flushBoardCommands: f.flush }),
}));
vi.mock("@/providers/task-editor-provider", () => ({ useTaskEditorContext: () => ({ taskEditor: f.editor }) }));
vi.mock("@/runtime/project-state-query", () => ({ fetchProjectState: f.read }));
vi.mock("@/runtime/runtime-config-query", () => ({ fetchRuntimeConfig: f.config }));
vi.mock("@/components/app-toaster", () => ({ showAppToast: f.toast, notifyError: f.failure }));
vi.mock("./background-task-creation", async (load) => ({
	...(await load<typeof importService>()),
	submitBackgroundTaskCreation: vi.fn(),
}));

const submit = vi.mocked(importService.submitBackgroundTaskCreation);
function state(folderOnly = false) {
	return createTestProjectStateResponse({
		repoPath: folderOnly ? "/folder" : "/there",
		revision: 37,
		git: { folderOnly, currentBranch: "work", defaultBranch: "trunk", branches: ["work", "trunk"] },
	});
}

function deferRead() {
	let finish!: (next: ReturnType<typeof state>) => void;
	f.read.mockReturnValueOnce(
		new Promise<ReturnType<typeof state>>((resolve) => {
			finish = resolve;
		}),
	);
	return finish;
}

describe("New task destination", () => {
	let root: Root;
	let props: Partial<ComponentProps<typeof TaskCreateDialog>>;
	function Harness() {
		props = useTaskCreationDestination(f.openTask);
		return null;
	}
	const render = () => act(async () => root.render(<Harness />));
	const select = (id: string) => act(async () => props.projectPicker!.onSelect(id));
	beforeEach(async () => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.resetAllMocks();
		f.editor.isInlineTaskCreateOpen = true;
		f.editor.newTaskPrompt = "Write checks";
		f.read.mockImplementation(async (id: string) => state(id === "folder"));
		f.config.mockResolvedValue(
			createTestRuntimeConfigResponse({ defaultUseWorktree: true, defaultBaseRef: "trunk" }),
		);
		f.flush.mockResolvedValue({ ok: true });
		submit.mockImplementation(async (prepared) => ({ taskId: prepared.command.task.taskId }));
		root = createRoot(document.createElement("div"));
		await render();
	});
	afterEach(() => {
		act(() => root.unmount());
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("does not override current-board creation, and drops stale project loads without moving the draft", async () => {
		expect(props.onCreateAndStart).toBeUndefined();
		expect(f.read).not.toHaveBeenCalled();
		vi.useFakeTimers();
		const finish = deferRead();
		await select("there");
		expect(props.submissionDisabled).toBe(true);
		expect(props.projectPicker?.status).toBeUndefined();
		act(() => vi.advanceTimersByTime(300));
		expect(props.projectPicker?.status).toBe("Loading project settings…");
		await select("folder");
		await act(async () => finish(state()));
		expect(props).toMatchObject({
			projectId: "folder",
			folderOnly: true,
			useWorktree: false,
			branchRef: "",
			submissionDisabled: false,
		});
		await act(async () => {
			await props.onCreateAndStart!({ keepDialogOpen: true });
		});
		expect(submit).toHaveBeenCalledWith(
			expect.objectContaining({
				projectId: "folder",
				command: expect.objectContaining({
					task: expect.objectContaining({ useWorktree: false, prompt: "Write checks" }),
				}),
			}),
			expect.objectContaining({ onAccepted: expect.any(Function) }),
		);
		expect(f.openTask).not.toHaveBeenCalled();
		expect(f.editor.handleCancelCreateTask).not.toHaveBeenCalled();
		expect(props.projectId).toBe("folder");
		await select("here");
		expect(props.onCreateAndStart).toBeUndefined();
	});

	it("restores only the destination's picker settings and silently revalidates before Start", async () => {
		vi.useFakeTimers();
		await select("there");
		await select("folder");
		const finish = deferRead();
		f.config.mockResolvedValueOnce(
			createTestRuntimeConfigResponse({
				defaultBaseRef: "work",
				defaultUseWorktree: false,
				agents: [createTestAgentDef("pi")],
			}),
		);
		await select("there");
		act(() => vi.advanceTimersByTime(500));
		expect(props.projectPicker?.status).toBeUndefined();
		expect(props).toMatchObject({
			agentId: "codex",
			branchRef: "trunk",
			useWorktree: true,
			submissionDisabled: true,
		});
		expect(props.onSetDefaultBaseRef).toBeUndefined();
		await act(async () => {
			await props.onCreateAndStart!();
		});
		expect(f.flush).not.toHaveBeenCalled();
		expect(submit).not.toHaveBeenCalled();
		await act(async () => finish(state()));
		expect(props).toMatchObject({ agentId: "pi", branchRef: "work", useWorktree: false, submissionDisabled: false });
		expect(props.projectPicker?.status).toBeUndefined();
	});

	it("ignores an earlier visit's late result even after returning to that destination", async () => {
		const first = deferRead();
		await select("there");
		const signal = f.read.mock.calls[0]?.[1] as AbortSignal;
		await select("here");
		expect(signal.aborted).toBe(true);
		const second = deferRead();
		await select("there");
		await act(async () => first(state()));
		expect(props.submissionDisabled).toBe(true);
		expect(props.branchOptions).toEqual([]);
		await act(async () => second(state()));
		expect(props.submissionDisabled).toBe(false);
		expect(props.branchRef).toBe("trunk");
	});

	it("keeps a warm draft after failure, retries in place and rejects a removed branch", async () => {
		await select("there");
		await select("here");
		f.config.mockRejectedValueOnce(new Error("offline"));
		await select("there");
		expect(props.branchRef).toBe("trunk");
		expect(props.projectPicker?.error).toContain("retry");
		expect(props.submissionDisabled).toBe(true);
		act(() => props.onBranchRefChange!("work"));
		act(() => props.onCodexOptionsChange!({ model: "edited" }));
		const finish = deferRead();
		await select("there");
		expect(props.branchRef).toBe("work");
		expect(props.projectPicker?.error).toBeUndefined();
		await act(async () =>
			finish({ ...state(), git: { currentBranch: "trunk", defaultBranch: "trunk", branches: ["trunk"] } }),
		);
		expect(props.codexOptions?.model).toBe("edited");
		expect(props.projectPicker?.error).toContain("Choose a base ref");
		expect(props.submissionDisabled).toBe(true);
		await act(async () => {
			await props.onCreateStartAndOpen!();
		});
		expect(submit).not.toHaveBeenCalled();
		act(() => props.onBranchRefChange!("trunk"));
		expect(props.submissionDisabled).toBe(false);
	});

	it("does not restore metadata across a relocation or accept a read for the old path", async () => {
		await select("there");
		const project = f.projects.find(({ id }) => id === "there")!;
		const finish = deferRead();
		try {
			project.path = "/moved";
			await render();
			expect(props.branchOptions).toEqual([]);
			expect(props.agentOptions).toEqual([]);
			expect(props.submissionDisabled).toBe(true);
			await act(async () => finish(state()));
			expect(props.projectPicker?.error).toContain("retry");
			expect(props.submissionDisabled).toBe(true);
		} finally {
			project.path = "/there";
		}
	});

	it("never submits a branch removed between picker validation and the post-flush read", async () => {
		await select("there");
		act(() => props.onBranchRefChange!("work"));
		f.read.mockResolvedValueOnce({
			...state(),
			git: { currentBranch: "trunk", defaultBranch: "trunk", branches: ["trunk"] },
		});
		await act(async () => {
			await props.onCreateAndStart!();
		});
		expect(submit).not.toHaveBeenCalled();
		expect(props.projectPicker?.error).toContain("no longer available");
	});

	it.each([false, true])("starts on the chosen project, navigating only on explicit open (%s)", async (open) => {
		await select("there");
		expect(props.branchRef).toBe("trunk");
		await act(async () => {
			await (open ? props.onCreateStartAndOpen! : props.onCreateAndStart!)();
		});
		expect(f.flush).toHaveBeenCalledExactlyOnceWith("there");
		const prepared = submit.mock.calls[0]![0];
		expect(prepared.projectId).toBe("there");
		expect(prepared.command.task).toMatchObject({ baseRef: "trunk", useWorktree: true });
		if (open)
			expect(f.openTask).toHaveBeenCalledExactlyOnceWith({
				projectId: "there",
				taskId: prepared.command.task.taskId,
				taskCreatedAt: prepared.command.task.createdAt,
			});
		else expect(f.openTask).not.toHaveBeenCalled();
		expect(f.editor.handleCancelCreateTask).toHaveBeenCalledOnce();
	});

	it.each(["success", "unconfirmed"] as const)(
		"dismisses ordinary Start on acceptance and reports its %s outcome outside the dialog",
		async (outcome) => {
			await select("there");
			let accept!: () => void;
			let finish!: () => void;
			submit.mockImplementationOnce((_prepared, options) => {
				if (!options?.onAccepted) throw new Error("Expected an acceptance callback.");
				accept = options.onAccepted;
				return new Promise((resolve, reject) => {
					finish = () =>
						outcome === "success"
							? resolve({ taskId: "created" })
							: reject(new importService.BackgroundTaskCreationUnconfirmedError("Not confirmed"));
				});
			});
			let result!: ReturnType<NonNullable<typeof props.onCreateAndStart>>;
			await act(async () => {
				result = props.onCreateAndStart!();
			});
			expect(props.submitting).toBe(true);
			expect(f.editor.handleCancelCreateTask).not.toHaveBeenCalled();
			act(() => {
				accept();
				accept();
			});
			expect(f.editor.handleCancelCreateTask).toHaveBeenCalledTimes(1);
			expect(f.toast).not.toHaveBeenCalled();
			f.editor.isInlineTaskCreateOpen = false;
			await render();
			f.editor.isInlineTaskCreateOpen = true;
			await render();
			expect(props.submitting).toBe(false);
			await select("there");

			// Start another task even with identical contents. Its editor lock and
			// outcome are independent from the already accepted launch.
			let finishSecond!: () => void;
			submit.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						finishSecond = () => resolve({ taskId: "second" });
					}),
			);
			let second!: typeof result;
			await act(async () => {
				second = props.onCreateAndStart!();
			});
			expect(submit).toHaveBeenCalledTimes(2);
			expect(submit.mock.calls[1]![0].command.task.taskId).not.toBe(submit.mock.calls[0]![0].command.task.taskId);
			await act(async () => {
				finish();
				await result;
			});
			expect(props.submitting).toBe(true);
			expect(f.editor.handleCancelCreateTask).toHaveBeenCalledTimes(1);
			expect(f.openTask).not.toHaveBeenCalled();
			if (outcome === "success") {
				expect(f.toast).toHaveBeenCalledWith(expect.objectContaining({ message: "Started task in There." }));
			} else {
				expect(props.projectPicker?.error).toBeUndefined();
				expect(f.failure).toHaveBeenCalledWith(expect.stringContaining("Task was created"));
			}
			await act(async () => {
				finishSecond();
				await second;
			});
			expect(props.submitting).toBe(false);
			expect(f.editor.handleCancelCreateTask).toHaveBeenCalledTimes(2);
		},
	);

	it("waits for the launch result before navigating on Start and open", async () => {
		await select("there");
		let finish!: () => void;
		submit.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = () => resolve({ taskId: "created" });
				}),
		);
		let result!: ReturnType<NonNullable<typeof props.onCreateAndStart>>;
		await act(async () => {
			result = props.onCreateStartAndOpen!();
		});
		expect(submit.mock.calls[0]).toHaveLength(1);
		expect(f.editor.handleCancelCreateTask).not.toHaveBeenCalled();
		expect(f.openTask).not.toHaveBeenCalled();
		await act(async () => {
			finish();
			await result;
		});
		expect(f.editor.handleCancelCreateTask).toHaveBeenCalledOnce();
		expect(f.openTask).toHaveBeenCalledOnce();
	});

	it("releases Create more on acceptance without closing or navigating", async () => {
		await select("there");
		let accept!: () => void;
		let finish!: () => void;
		submit.mockImplementationOnce((prepared, options) => {
			accept = options!.onAccepted!;
			return new Promise((resolve) => {
				finish = () => resolve({ taskId: prepared.command.task.taskId, warning: "Start failed." });
			});
		});
		let submitted!: ReturnType<NonNullable<typeof props.onCreateStartAndOpen>>;
		await act(async () => {
			submitted = props.onCreateStartAndOpen!({ keepDialogOpen: true });
		});
		expect(props.submitting).toBe(true);
		await act(async () => accept());
		await expect(submitted).resolves.toBe(submit.mock.calls[0]![0].command.task.taskId);
		expect(props.submitting).toBe(false);
		expect(props.projectId).toBe("there");
		act(() => props.onCodexOptionsChange!({ model: "next-draft" }));
		await act(async () => finish());
		expect(props.codexOptions?.model).toBe("next-draft");
		expect(f.toast).toHaveBeenCalledWith({ intent: "warning", message: "There: Start failed." });
		expect(f.editor.handleCancelCreateTask).not.toHaveBeenCalled();
		expect(f.openTask).not.toHaveBeenCalled();
	});

	it("does not dismiss a newer modal when an earlier Start is accepted late", async () => {
		await select("there");
		let accept!: () => void;
		let finish!: () => void;
		submit.mockImplementationOnce((_prepared, options) => {
			if (!options?.onAccepted) throw new Error("Expected an acceptance callback.");
			accept = options.onAccepted;
			return new Promise((resolve) => {
				finish = () => resolve({ taskId: "created", warning: "Task was created, but Start failed." });
			});
		});
		let result!: ReturnType<NonNullable<typeof props.onCreateAndStart>>;
		await act(async () => {
			result = props.onCreateAndStart!();
		});
		f.editor.isInlineTaskCreateOpen = false;
		await render();
		f.editor.isInlineTaskCreateOpen = true;
		await render();
		act(accept);
		expect(f.editor.handleCancelCreateTask).not.toHaveBeenCalled();
		await act(async () => {
			finish();
			await result;
		});
		expect(f.editor.handleCancelCreateTask).not.toHaveBeenCalled();
		expect(f.toast).toHaveBeenCalledWith({
			intent: "warning",
			message: "There: Task was created, but Start failed.",
		});
	});

	it("blocks duplicate submits and retries only the same failed intent", async () => {
		await select("there");
		submit.mockRejectedValueOnce(new importService.BackgroundTaskCreationUnconfirmedError("Not confirmed"));
		await act(async () => {
			await Promise.all([props.onCreateAndStart!(), props.onCreateAndStart!()]);
		});
		expect(submit).toHaveBeenCalledOnce();
		expect(props.projectPicker?.error).toBe("Not confirmed");
		expect(f.editor.handleCancelCreateTask).not.toHaveBeenCalled();
		f.editor.newTaskPrompt = "A different prompt";
		await render();
		await act(async () => {
			await props.onCreateAndStart!();
		});
		expect(submit).toHaveBeenCalledOnce();
		expect(props.projectPicker?.error).toContain("The previous Start is unconfirmed");
		f.editor.newTaskPrompt = "Write checks";
		await render();
		await act(async () => {
			await props.onCreateStartAndOpen!();
		});
		expect(submit.mock.calls[1]![0]).toBe(submit.mock.calls[0]![0]);
	});

	it("reports recovery in Review without opening a failed Start and open", async () => {
		await select("there");
		const warning = "Task was created, but Start failed. Open the task in Review and use Start to try again.";
		submit.mockImplementationOnce(async (prepared) => ({ taskId: prepared.command.task.taskId, warning }));
		await act(async () => {
			await props.onCreateStartAndOpen!();
		});
		expect(f.editor.handleCancelCreateTask).toHaveBeenCalledOnce();
		expect(f.openTask).not.toHaveBeenCalled();
		expect(f.toast).toHaveBeenCalledExactlyOnceWith({ intent: "warning", message: `There: ${warning}` });
	});

	it("scopes model choices to the destination instead of carrying an override across catalogs", async () => {
		await select("there");
		expect(props.codexOptions).toBeUndefined();
		act(() => props.onCodexOptionsChange!({ model: "remote-model" }));
		expect(props.codexOptions?.model).toBe("remote-model");
		await select("folder");
		expect(props.codexOptions).toBeUndefined();
		await act(async () => {
			await props.onCreateAndStart!();
		});
		const submitted = submit.mock.calls[0]![0];
		expect(submitted.command.task.codexOptions).toBeUndefined();
		expect(f.editor.newTaskCodexOptions.model).toBe("original-only");
	});

	it.each([false, true])(
		"reports a late outcome without navigating away from a newer workspace (failure=%s)",
		async (failed) => {
			await select("there");
			let finish!: () => void;
			submit.mockImplementationOnce(
				() =>
					new Promise((resolve, reject) => {
						finish = () =>
							failed
								? reject(new importService.BackgroundTaskCreationUnconfirmedError("Unconfirmed"))
								: resolve({ taskId: "created" });
					}),
			);
			let result!: ReturnType<NonNullable<typeof props.onCreateStartAndOpen>>;
			await act(async () => {
				result = props.onCreateStartAndOpen!();
			});
			expect(props.submitting).toBe(true);
			f.editor.isInlineTaskCreateOpen = false;
			await render();
			await act(async () => {
				finish();
				await result;
			});
			expect(f.openTask).not.toHaveBeenCalled();
			expect(f.editor.handleCancelCreateTask).not.toHaveBeenCalled();
			if (failed) {
				expect(f.failure).toHaveBeenCalledWith("There: Unconfirmed");
				f.editor.isInlineTaskCreateOpen = true;
				await render();
				await select("there");
				await act(async () => {
					await props.onCreateAndStart!();
				});
				expect(submit.mock.calls[1]![0]).toBe(submit.mock.calls[0]![0]);
			} else expect(f.toast).toHaveBeenCalledWith(expect.objectContaining({ message: "Started task in There." }));
		},
	);

	it("never falls back to the current project when a destination cannot load", async () => {
		f.config.mockRejectedValueOnce(new Error("Unavailable"));
		await select("there");
		expect(props.projectPicker?.error).toBeTruthy();
		expect(props.submissionDisabled).toBe(true);
		await act(async () => {
			await props.onCreateAndStart!();
		});
		expect(submit).not.toHaveBeenCalled();
		f.editor.isInlineTaskCreateOpen = false;
		await render();
		f.editor.isInlineTaskCreateOpen = true;
		await render();
		expect(props.onCreateAndStart).toBeUndefined();
	});
});
