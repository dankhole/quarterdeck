import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { TopBarProjectShortcutControl } from "./top-bar-project-shortcut-control";

it("aligns the labeled first-shortcut icon picker with the label and command inputs", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	try {
		await act(async () =>
			root.render(<TopBarProjectShortcutControl onRunShortcut={vi.fn()} onCreateFirstShortcut={vi.fn()} />),
		);
		await act(async () => container.querySelector("button")!.click());
		const dialog = document.querySelector('[role="dialog"]')!;
		const icon = dialog.querySelector<HTMLButtonElement>('button[aria-label^="Shortcut icon:"]')!;
		const field = icon.closest(".kb-floating-picker")!;
		expect(field.querySelector(".kb-floating-label")).toBe(icon.labels[0]);
		const row = field.parentElement!;
		expect(row.classList.contains("items-end")).toBe(true);
		expect(row.querySelectorAll(".kb-floating-compact")).toHaveLength(3);
		expect([...row.querySelectorAll("label")].map((label) => label.textContent)).toEqual([
			"Icon",
			"Button label",
			"Shell command",
		]);
		await act(async () => icon.click());
		expect(icon.getAttribute("aria-expanded")).toBe("true");
	} finally {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});
