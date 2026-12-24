import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CheckoutConfirmationDialog, type CheckoutDialogState } from "./checkout-confirmation-dialog";

const branch = "feature/search-layout";
const dirtyState = { type: "dirty_warning", branch, scope: "task", taskId: "task", baseRef: "main" } as const;

describe("CheckoutConfirmationDialog", () => {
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

	async function render(state: CheckoutDialogState, onStashAndCheckout?: () => void) {
		const onClose = vi.fn();
		const onConfirmCheckout = vi.fn();
		await act(async () =>
			root.render(
				<CheckoutConfirmationDialog
					state={state}
					onClose={onClose}
					onConfirmCheckout={onConfirmCheckout}
					onStashAndCheckout={onStashAndCheckout}
				/>,
			),
		);
		const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
		return { dialog, onClose, onConfirmCheckout };
	}

	it.each<{ state: CheckoutDialogState; title: string }>([
		{ state: { type: "blocked", branch, taskTitle: "Search redesign" }, title: "Branch in use" },
		{ state: dirtyState, title: "Uncommitted changes" },
		{ state: { type: "confirm", branch, scope: "home" }, title: "Switch home repository branch" },
		{ state: { type: "confirm", branch, scope: "task" }, title: "Switch task worktree branch" },
	])("exposes an accessible title and consequence for $title", async ({ state, title }) => {
		const { dialog } = await render(state);
		expect(document.getElementById(dialog.getAttribute("aria-labelledby") ?? "")?.textContent).toBe(title);
		expect(document.getElementById(dialog.getAttribute("aria-describedby") ?? "")?.textContent).toContain(branch);
	});

	it("keeps Stash & Switch primary and Proceed anyway actionable but secondary", async () => {
		const stash = vi.fn();
		const { dialog, onClose, onConfirmCheckout } = await render(dirtyState, stash);
		const [cancel, proceed, save] = dialog.querySelectorAll("button");
		expect(document.activeElement).toBe(cancel);
		expect(proceed?.textContent).toBe("Proceed anyway");
		expect(proceed?.classList.contains("bg-transparent")).toBe(true);
		expect(save?.textContent).toBe("Stash & Switch");
		expect(save?.classList.contains("bg-readable-action")).toBe(true);
		await act(async () => save?.click());
		expect(stash).toHaveBeenCalledOnce();
		expect(onClose).not.toHaveBeenCalled();
		expect(onConfirmCheckout).not.toHaveBeenCalled();
		await act(async () => proceed?.click());
		expect(onConfirmCheckout).toHaveBeenCalledExactlyOnceWith(branch, "task", "task", "main");
		expect(onClose).toHaveBeenCalledOnce();
	});

	it("keeps Proceed anyway primary when there is no stash action", async () => {
		const { dialog } = await render(dirtyState);
		const actions = dialog.querySelectorAll(".bg-readable-action");
		expect(actions).toHaveLength(1);
		expect(actions[0]?.textContent).toBe("Proceed anyway");
	});
});
