import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskInlineEditCard } from "@/components/task/task-inline-edit-card";
import { startImageRead } from "@/components/task/task-prompt-composer.test-helpers";
import { TooltipProvider } from "@/components/ui/tooltip";
import { installTestClassicStyle } from "@/test-utils/classic-style";

const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

describe("TaskInlineEditCard", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
		vi.useRealTimers();
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
	});

	it("keeps an edit on outside clicks and offers explicit Save, Save & Start, and Cancel", async () => {
		const onSave = vi.fn();
		const onSaveAndStart = vi.fn();
		const onCancel = vi.fn();
		await act(async () =>
			root.render(
				<TaskInlineEditCard
					prompt="Updated prompt"
					onPromptChange={() => {}}
					projectId="project-1"
					onSave={onSave}
					onSaveAndStart={onSaveAndStart}
					onCancel={onCancel}
				/>,
			),
		);
		expect(container.querySelector("#inline-task-branch-select")).toBeNull();
		await act(async () => document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
		expect(onSave).not.toHaveBeenCalled();
		expect(onCancel).not.toHaveBeenCalled();
		const buttons = [...container.querySelectorAll("button")];
		await act(async () => buttons.find((button) => button.textContent === "Save")?.click());
		await act(async () => buttons.find((button) => button.textContent === "Save & Start")?.click());
		await act(async () => buttons.find((button) => button.textContent?.startsWith("Cancel"))?.click());
		expect(onSave).toHaveBeenCalledOnce();
		expect(onSaveAndStart).toHaveBeenCalledOnce();
		expect(onCancel).toHaveBeenCalledOnce();
		await act(async () =>
			document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true })),
		);
		expect(onCancel).toHaveBeenCalledTimes(2);
	});

	it("dismisses a pending file search before Escape cancels the inline draft", async () => {
		vi.useFakeTimers();
		const onCancel = vi.fn();
		await act(async () =>
			root.render(
				<TaskInlineEditCard
					prompt="@file"
					onPromptChange={vi.fn()}
					projectId="p"
					onSave={vi.fn()}
					onCancel={onCancel}
				/>,
			),
		);
		const prompt = container.querySelector("textarea")!;
		await act(async () => {
			prompt.setSelectionRange(5, 5);
			prompt.click();
		});
		expect(document.body.textContent).not.toContain("Loading files...");
		const pressEscape = () =>
			act(async () => {
				prompt.dispatchEvent(
					new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }),
				);
			});
		await pressEscape();
		expect(onCancel).not.toHaveBeenCalled();
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		await pressEscape();
		expect(onCancel).toHaveBeenCalledOnce();
	});

	it("blocks both inline save actions and shortcuts until the paste is attached", async () => {
		const onSave = vi.fn();
		const onSaveAndStart = vi.fn();
		const onImagesChange = vi.fn();
		await act(async () =>
			root.render(
				<TaskInlineEditCard
					prompt="Draft"
					onPromptChange={vi.fn()}
					projectId="p"
					{...{ onSave, onSaveAndStart, onImagesChange }}
				/>,
			),
		);
		const finish = startImageRead(container, "paste", "pending.png");
		const buttons = [...container.querySelectorAll("button")];
		expect(buttons.map((button) => button.disabled)).toEqual([true, true]);
		const prompt = container.querySelector("textarea")!;
		const pressEnter = (shiftKey: boolean) =>
			prompt.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, shiftKey, bubbles: true, cancelable: true }),
			);
		await act(async () => {
			for (const button of buttons) button.click();
			pressEnter(false);
			pressEnter(true);
		});
		expect(onSave).not.toHaveBeenCalled();
		expect(onSaveAndStart).not.toHaveBeenCalled();
		await act(async () => finish());
		expect(onImagesChange).toHaveBeenCalledOnce();
		expect(buttons.map((button) => button.disabled)).toEqual([false, false]);
		await act(async () => pressEnter(true));
		expect(onSaveAndStart).toHaveBeenCalledOnce();
	});

	it("ignores a pending drop when the inline editor switches tasks", async () => {
		const onImagesChange = vi.fn();
		const render = (id: string) =>
			act(async () =>
				root.render(
					<TaskInlineEditCard
						idPrefix={`inline-edit-task-${id}`}
						projectId="project-1"
						prompt="Same prompt"
						onPromptChange={vi.fn()}
						onImagesChange={onImagesChange}
						onSave={vi.fn()}
					/>,
				),
			);
		await render("a");
		const finish = startImageRead(container, "drop", "a.png");
		await render("b");
		expect(container.querySelector("button")?.disabled).toBe(false);
		await act(async () => finish());
		expect(onImagesChange).not.toHaveBeenCalled();
	});

	it("labels both inline fields and retains the Classic ghost picker and bordered editor", async () => {
		const style = installTestClassicStyle(false);
		try {
			await act(async () =>
				root.render(
					<TooltipProvider>
						<TaskInlineEditCard
							prompt="Task"
							onPromptChange={vi.fn()}
							onSave={vi.fn()}
							projectId={null}
							onBranchRefChange={vi.fn()}
						/>
					</TooltipProvider>,
				),
			);
			const prompt = container.querySelector("textarea")!;
			const branch = container.querySelector<HTMLButtonElement>("#inline-task-branch-select")!;
			expect(prompt.labels[0]?.textContent).toBe("Instructions");
			expect(prompt.classList.contains("kb-floating-control")).toBe(true);
			expect(prompt.classList.contains("border-border-bright")).toBe(false);
			expect(branch.labels[0]?.textContent).toBe("Base ref");
			expect(branch.closest(".kb-floating-picker")?.querySelector(".kb-floating-label")).toBe(branch.labels[0]);
			expect(branch.dataset.actionVariant).toBe("default");

			act(() => style.set(true));
			expect(container.querySelector(".kb-floating-field")).toBeNull();
			expect(container.querySelector("textarea")?.classList.contains("border-border-bright")).toBe(true);
			expect(branch.dataset.actionVariant).toBe("ghost");
			expect(branch.labels[0]?.textContent).toBe("Base ref");
		} finally {
			act(() => style.dispose());
		}
	});

	it.each([undefined, false, true])(
		"uses grouping %s without changing the selected canonical branch",
		async (groupBranchesByFolder) => {
			const onBranchRefChange = vi.fn();
			await act(async () =>
				root.render(
					<TooltipProvider>
						<TaskInlineEditCard
							prompt="Task"
							onPromptChange={() => {}}
							onSave={() => {}}
							projectId="project-1"
							branchRef="feature/nested/a"
							branchOptions={[{ value: "feature/nested/a", label: "feature/nested/a (current)" }]}
							onBranchRefChange={onBranchRefChange}
							groupBranchesByFolder={groupBranchesByFolder}
						/>
					</TooltipProvider>,
				),
			);
			await act(async () =>
				vi.waitFor(() => expect(document.activeElement).toBe(container.querySelector("textarea"))),
			);
			await act(async () => container.querySelector<HTMLButtonElement>("#inline-task-branch-select")?.click());
			const menu = document.querySelector('[data-radix-popper-content-wrapper] > [role="dialog"]');
			expect(menu).not.toBeNull();
			expect(menu?.querySelectorAll("button[aria-expanded]").length).toBe(groupBranchesByFolder ? 2 : 0);
			const leaf = Array.from(menu!.querySelectorAll("button")).find(
				(button) => !button.hasAttribute("aria-expanded"),
			);
			expect(leaf?.textContent).toBe(groupBranchesByFolder ? "a (current)" : "feature/nested/a (current)");
			await act(async () => leaf?.click());
			expect(onBranchRefChange).toHaveBeenCalledExactlyOnceWith("feature/nested/a");
		},
	);
});
