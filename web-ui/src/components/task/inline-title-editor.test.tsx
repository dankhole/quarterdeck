import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InlineTitleEditor } from "@/components/task/inline-title-editor";
import { TooltipProvider } from "@/components/ui/tooltip";

describe("InlineTitleEditor", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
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
	});

	function renderEditor(props: Partial<React.ComponentProps<typeof InlineTitleEditor>>): void {
		act(() => {
			root.render(
				<TooltipProvider>
					<InlineTitleEditor
						cardId="task-1"
						currentTitle="Test title"
						onSave={vi.fn()}
						onClose={vi.fn()}
						stopEvent={vi.fn()}
						{...props}
					/>
				</TooltipProvider>,
			);
		});
	}

	it("uses Sparkles icon for the regenerate button", () => {
		renderEditor({ onRegenerate: vi.fn() });
		const button = container.querySelector("button[aria-label='Auto-generate title']");
		expect(button).not.toBeNull();
		// Sparkles icon renders as an SVG — verify it's present
		const svg = button?.querySelector("svg");
		expect(svg).not.toBeNull();
	});

	it("does not render the regenerate button when onRegenerate is not provided", () => {
		renderEditor({});
		const button = container.querySelector("button[aria-label='Auto-generate title']");
		expect(button).toBeNull();
	});

	it("renders the regenerate button as enabled", () => {
		renderEditor({ onRegenerate: vi.fn() });
		const button = container.querySelector("button[aria-label='Auto-generate title']") as HTMLButtonElement;
		expect(button).not.toBeNull();
		expect(button.disabled).toBe(false);
	});

	it("fires onRegenerate so the server provider chain can run", () => {
		const onRegenerate = vi.fn();
		renderEditor({ onRegenerate });
		const button = container.querySelector("button[aria-label='Auto-generate title']") as HTMLButtonElement;
		act(() => {
			button.click();
		});
		expect(onRegenerate).toHaveBeenCalledWith("task-1");
	});

	it("keeps the editor open when focus moves to the generate button", () => {
		const onRegenerate = vi.fn();
		const onClose = vi.fn();
		const onSave = vi.fn();
		renderEditor({ onRegenerate, onClose, onSave });
		const input = container.querySelector<HTMLInputElement>("input")!;
		const button = container.querySelector<HTMLButtonElement>("button[aria-label='Auto-generate title']")!;
		act(() => {
			input.focus();
			button.focus();
		});
		expect(document.activeElement).toBe(button);
		expect(onClose).not.toHaveBeenCalled();
		act(() => button.click());
		expect(onRegenerate).toHaveBeenCalledExactlyOnceWith("task-1");
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(onSave).not.toHaveBeenCalled();
	});

	it("still handles leaving the editor after an abandoned generate click", () => {
		const onRegenerate = vi.fn();
		const onClose = vi.fn();
		renderEditor({ onRegenerate, onClose });
		const input = container.querySelector<HTMLInputElement>("input")!;
		const button = container.querySelector<HTMLButtonElement>("button[aria-label='Auto-generate title']")!;
		act(() => {
			input.focus();
			button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
			input.blur();
		});
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(onRegenerate).not.toHaveBeenCalled();
	});
});
