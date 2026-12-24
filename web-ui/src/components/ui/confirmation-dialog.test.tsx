import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmationDialog } from "./confirmation-dialog";
import { AlertDialogDescription } from "./dialog";

const title = "Trash task with uncommitted changes?";

describe("ConfirmationDialog", () => {
	let root: Root;
	let container: HTMLDivElement;
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	});

	it("preserves accessible title and description in a content-sized confirmation", async () => {
		const onCancel = vi.fn();
		const onConfirm = vi.fn();
		await act(async () =>
			root.render(
				<ConfirmationDialog
					open
					warning
					title={title}
					confirmLabel="Move to Trash"
					onCancel={onCancel}
					onConfirm={onConfirm}
				>
					<AlertDialogDescription>
						Work on <code>quarterdeck/branch</code> will be kept.
					</AlertDialogDescription>
				</ConfirmationDialog>,
			),
		);
		const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
		const [cancel, confirm] = dialog.querySelectorAll("button");
		expect(dialog.style.width).toBe("max-content");
		expect(dialog.style.maxWidth).toContain("500px");
		expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toBe(title);
		expect(document.getElementById(dialog.getAttribute("aria-describedby")!)?.textContent).toBe(
			"Work on quarterdeck/branch will be kept.",
		);
		expect(document.activeElement).toBe(cancel);
		expect(dialog.querySelector(".lucide-triangle-alert")?.getAttribute("aria-hidden")).toBe("true");
		await act(async () => confirm?.click());
		expect(onConfirm).toHaveBeenCalledOnce();
		expect(onCancel).not.toHaveBeenCalled();
		await act(async () => cancel?.click());
		expect(onCancel).toHaveBeenCalledOnce();
	});
});
