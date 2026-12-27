import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskPromptComposer } from "./task-prompt-composer";

describe("TaskPromptComposer", () => {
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

	it("routes the two submit shortcuts separately and ignores Alt+Enter", async () => {
		const onSubmit = vi.fn();
		const onShiftSubmit = vi.fn();
		await act(async () =>
			root.render(
				<TaskPromptComposer
					value="Prompt"
					onValueChange={vi.fn()}
					onSubmit={onSubmit}
					onShiftSubmit={onShiftSubmit}
				/>,
			),
		);
		const prompt = container.querySelector("textarea");
		if (!prompt) throw new Error("Expected the prompt textarea");
		const pressEnter = async (modifiers: KeyboardEventInit) =>
			act(async () => {
				prompt.dispatchEvent(
					new KeyboardEvent("keydown", { key: "Enter", bubbles: true, ctrlKey: true, ...modifiers }),
				);
			});
		await pressEnter({});
		expect(onSubmit).toHaveBeenCalledOnce();
		expect(onShiftSubmit).not.toHaveBeenCalled();
		await pressEnter({ shiftKey: true });
		await pressEnter({ altKey: true });
		expect(onSubmit).toHaveBeenCalledOnce();
		expect(onShiftSubmit).toHaveBeenCalledOnce();
	});

	it("keeps the inline caption outside the scrollable height without exceeding the editor cap", async () => {
		const render = (value: string) =>
			act(async () =>
				root.render(<TaskPromptComposer floatingLabel="Instructions" value={value} onValueChange={vi.fn()} />),
			);
		await render("");
		const editor = container.querySelector("textarea")!;
		Object.defineProperties(editor, {
			offsetHeight: { value: 125 },
			clientHeight: { value: 104 },
			scrollHeight: { get: () => editor.value.length * 20 },
		});
		await render("1234567");
		expect(editor.style.height).toBe("161px");
		await render("1234567890");
		expect(editor.style.height).toBe("200px");
	});

	it("opens the image picker from the toolbar and adds the chosen image", async () => {
		const onImagesChange = vi.fn();
		await act(async () =>
			root.render(
				<TaskPromptComposer
					value="Describe a bug"
					onValueChange={vi.fn()}
					onImagesChange={onImagesChange}
					toolbarContent={<span>Paste images</span>}
				/>,
			),
		);
		const attach = container.querySelector("button")!;
		const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
		const openPicker = vi.spyOn(fileInput, "click");
		expect(attach.textContent?.trim()).toBe("Attach image");
		const help = container.querySelector("textarea")?.getAttribute("aria-describedby");
		const hint = document.getElementById(help ?? "");
		expect(hint?.textContent).toBe("Paste images");
		expect(attach.nextElementSibling).toBe(hint);
		await act(async () => attach.click());
		expect(openPicker).toHaveBeenCalledOnce();
		const image = new File(["image example"], "screenshot.png", { type: "image/png" });
		Object.defineProperty(fileInput, "files", { value: [image] });
		await act(async () => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
		await vi.waitFor(() =>
			expect(onImagesChange).toHaveBeenCalledWith([
				expect.objectContaining({ name: "screenshot.png", mimeType: "image/png" }),
			]),
		);
	});
});
