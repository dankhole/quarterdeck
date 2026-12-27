import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskInlineEditCard } from "@/components/task/task-inline-edit-card";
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
