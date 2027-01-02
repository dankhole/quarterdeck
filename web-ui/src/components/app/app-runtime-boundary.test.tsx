import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppRuntimeBoundary } from "@/components/app/app-runtime-boundary";
import { type UseTaskEditorResult, useTaskEditor } from "@/hooks/board/use-task-editor";
import type { BoardData, TaskImage } from "@/types";

const connection = vi.hoisted(() => ({ isRuntimeDisconnected: false, streamError: null as string | null }));
const runtime = vi.hoisted(() => ({ isQuarterdeckAccessBlocked: false }));
vi.mock("@/providers/project-provider", () => ({ useProjectRuntimeStreamContext: () => connection }));
vi.mock("@/providers/project-runtime-provider", () => ({ useProjectRuntimeContext: () => runtime }));

describe("AppRuntimeBoundary", () => {
	let root: Root;
	let container: HTMLDivElement;
	let editor: UseTaskEditorResult;
	const unmount = vi.fn();
	const showModal = vi.fn();
	const close = vi.fn();

	function Editor(): React.ReactNode {
		const [board] = useState<BoardData>({ columns: [] });
		const [, setSelectedTaskId] = useState<string | null>(null);
		editor = useTaskEditor({
			board,
			setSelectedTaskId,
			currentProjectId: "project-1",
			createTaskBranchOptions: [{ value: "main", label: "main" }],
			defaultTaskBranchRef: "main",
			agentConfig: { selectedAgentId: "codex", agents: [] },
		});
		useEffect(() => unmount, []);
		return <textarea aria-label="Draft prompt" defaultValue="Local editor state" />;
	}

	function render(): void {
		act(() =>
			root.render(
				<AppRuntimeBoundary>
					<Editor />
				</AppRuntimeBoundary>,
			),
		);
	}

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value: showModal });
		Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value: close });
		connection.isRuntimeDisconnected = false;
		connection.streamError = null;
		runtime.isQuarterdeckAccessBlocked = false;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
		Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
		vi.unstubAllGlobals();
		vi.clearAllMocks();
	});

	it("preserves draft prompts, images, and editor DOM through repeated disconnects", () => {
		render();
		const input = container.querySelector("textarea");
		const images: TaskImage[] = [{ id: "image-1", name: "draft.png", data: "YQ==", mimeType: "image/png" }];
		act(() => {
			editor.handleOpenCreateTask();
			editor.setNewTaskPrompt("Unsaved prompt");
			editor.setNewTaskImages(images);
			editor.setEditTaskPrompt("Unsaved edit");
			editor.setEditTaskImages(images);
		});
		for (const disconnected of [true, false, true, false]) {
			connection.isRuntimeDisconnected = disconnected;
			connection.streamError = disconnected ? "Connection lost" : null;
			render();
			expect(document.querySelector('[role="status"]') !== null).toBe(disconnected);
			expect(container.querySelector("textarea")).toBe(input);
			expect(editor.newTaskPrompt).toBe("Unsaved prompt");
			expect(editor.newTaskImages).toEqual(images);
			expect(editor.editTaskPrompt).toBe("Unsaved edit");
			expect(editor.editTaskImages).toEqual(images);
			expect(editor.isInlineTaskCreateOpen).toBe(true);
			expect(unmount).not.toHaveBeenCalled();
		}
		expect(showModal).not.toHaveBeenCalled();
		expect(close).not.toHaveBeenCalled();
	});

	it("keeps local controls and portaled draft review reachable while desktop is offline", () => {
		connection.isRuntimeDisconnected = true;
		const review = vi.fn();
		const keydown = vi.fn();
		document.addEventListener("keydown", keydown);
		try {
			act(() =>
				root.render(
					<AppRuntimeBoundary>
						<button type="button" onClick={review}>
							Review drafts
						</button>
					</AppRuntimeBoundary>,
				),
			);
			expect(document.querySelector("dialog")).toBeNull();
			expect(showModal).not.toHaveBeenCalled();
			expect(document.querySelector('[role="status"]')?.textContent).toContain("Local drafts remain available");
			const button = container.querySelector("button")!;
			button.focus();
			expect(document.activeElement).toBe(button);
			button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
			act(() => button.click());
			expect(review).toHaveBeenCalledOnce();
			expect(keydown).toHaveBeenCalledOnce();
		} finally {
			document.removeEventListener("keydown", keydown);
		}
	});

	it("still gates organizational access", () => {
		runtime.isQuarterdeckAccessBlocked = true;
		render();
		expect(container.querySelector("textarea")).toBeNull();
		expect(container.textContent).toContain("Quarterdeck is not enabled for your organization");
	});
});
