import { resolveTaskCardColor } from "@runtime-contract";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { TaskTrashWarningDialog } from "./task-trash-warning-dialog";

it("opens the compact warning and explains that uncommitted work is kept", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const onConfirm = vi.fn();
	try {
		await act(async () =>
			root.render(
				<TaskTrashWarningDialog
					open
					warning={{ taskTitle: "Review search layout", fileCount: 2, worktreeInfo: null, isNonIsolated: false }}
					onConfirm={onConfirm}
					onCancel={vi.fn()}
				/>,
			),
		);
		const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
		expect(dialog.style.maxWidth).toContain("500px");
		expect(dialog.querySelector(".lucide-triangle-alert")?.getAttribute("aria-hidden")).toBe("true");
		expect(dialog.querySelector("h2")?.textContent).toBe("Trash task with uncommitted changes?");
		expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.getAttribute("aria-label")).toBeNull();
		const description = document.getElementById(dialog.getAttribute("aria-describedby")!)!;
		expect(description.firstElementChild?.textContent).toBe("Review search layout");
		expect(description.lastElementChild?.textContent).toBe(
			"This stops the session but keeps the worktree and 2 uncommitted files. You can restore the task later.",
		);
		const confirm = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Move to Trash");
		await act(async () => confirm?.click());
		expect(onConfirm).toHaveBeenCalledOnce();
	} finally {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});

it("shows the actual project as a right-hand scoped badge without changing the action title", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const project = {
		id: "unrelated-id",
		name: "A very long project display name that should truncate in this narrow dialog",
	};
	try {
		await act(async () =>
			root.render(
				<TaskTrashWarningDialog
					open
					warning={{
						taskTitle: "Review search layout",
						fileCount: 0,
						worktreeInfo: null,
						isNonIsolated: true,
						project,
					}}
					onConfirm={vi.fn()}
					onCancel={vi.fn()}
				/>,
			),
		);
		const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
		const header = dialog.querySelector(".rounded-t-xl")!;
		const badge = header.querySelector<HTMLElement>(".kb-project-identity")!;
		expect(header.querySelector("h2")?.textContent).toBe("Trash task?");
		const accessibleTitle = document.getElementById(dialog.getAttribute("aria-labelledby")!)!;
		expect(accessibleTitle.textContent).toBe("Trash task?");
		expect(accessibleTitle.getAttribute("aria-label")).toBe(`Trash task? — ${project.name}`);
		expect(header.lastElementChild).toBe(badge);
		expect(badge.title).toBe(project.name);
		expect(badge.querySelector("span")?.classList.contains("truncate")).toBe(true);
		expect(badge.style.getPropertyValue("--project-identity-color")).toBe(resolveTaskCardColor(project.id));
		expect(dialog.textContent).toContain("Review search layout");
		expect(dialog.textContent).toContain(
			"This stops the session in the shared folder. Restore the task to resume it.",
		);
	} finally {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});
