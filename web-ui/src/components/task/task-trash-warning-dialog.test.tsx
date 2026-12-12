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
		expect(dialog.querySelector("strong")?.textContent).toBe("Review search layout");
		expect(dialog.textContent).toContain("has 2 uncommitted files");
		expect(dialog.textContent).toContain(
			"The isolated worktree and its changes are kept, so you can restore the task later.",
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
