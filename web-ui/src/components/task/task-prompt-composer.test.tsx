import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { TaskImage } from "@/types";
import { TaskPromptComposer } from "./task-prompt-composer";
import { startImageRead } from "./task-prompt-composer.test-helpers";

const { searchFiles } = vi.hoisted(() => ({ searchFiles: vi.fn() }));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ project: { searchFiles: { query: searchFiles } } }),
}));

function debounceSearch() {
	return act(async () => {
		await vi.advanceTimersByTimeAsync(120);
	});
}

describe("TaskPromptComposer", () => {
	let root: Root;
	let container: HTMLDivElement;
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		searchFiles.mockReset();
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		vi.useRealTimers();
		vi.restoreAllMocks();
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

	it("merges overlapping reads into the current images without restoring a removed attachment", async () => {
		function Draft() {
			const [images, setImages] = useState<TaskImage[]>([
				{ id: "old", name: "old.png", mimeType: "image/png", data: "YQ==" },
			]);
			return (
				<TooltipProvider>
					<TaskPromptComposer value="Draft" onValueChange={vi.fn()} images={images} onImagesChange={setImages} />
				</TooltipProvider>
			);
		}
		await act(async () => root.render(<Draft />));
		const finishPicker = startImageRead(container, "picker", "picked.png");
		const finishPaste = startImageRead(container, "paste", "pasted.png");
		const finishDrop = startImageRead(container, "drop", "dropped.png");
		await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Remove old.png"]')!.click());
		await act(async () => {
			finishDrop();
			finishPaste();
			finishPicker();
		});
		const names = Array.from(container.querySelectorAll("[data-task-image-preview]"), (chip) => chip.textContent);
		expect(names.sort()).toEqual(["dropped.png", "pasted.png", "picked.png"]);
	});

	it("drops visible and in-flight file suggestions immediately when the query changes", async () => {
		vi.useFakeTimers();
		let resolveOld!: (result: { files: { path: string }[] }) => void;
		searchFiles
			.mockResolvedValueOnce({ files: [{ path: "first.ts" }, { path: "first.test.ts" }] })
			.mockReturnValueOnce(new Promise((resolve) => (resolveOld = resolve)))
			.mockResolvedValueOnce({ files: [{ path: "new file.ts" }] });
		function Draft() {
			const [value, setValue] = useState("");
			return <TaskPromptComposer value={value} onValueChange={setValue} projectId="p" />;
		}
		await act(async () => root.render(<Draft />));
		const prompt = container.querySelector("textarea")!;
		const type = (value: string) =>
			act(async () => {
				Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(prompt, value);
				prompt.dispatchEvent(new Event("input", { bubbles: true }));
			});
		const press = (key: string) =>
			act(async () => prompt.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
		await type("@first");
		expect(document.querySelector('[role="dialog"]:not([hidden])')).toBeNull();
		await debounceSearch();
		expect(document.querySelector(".kb-picker-active")?.textContent).toContain("first.ts");
		await press("ArrowDown");
		expect(document.querySelector(".kb-picker-active")?.textContent).toContain("first.test.ts");
		await type("@old");
		expect(document.querySelector(".kb-picker-active")).toBeNull();
		expect(document.body.textContent).not.toContain("first.ts");
		await press("Tab");
		expect(prompt.value).toBe("@old");
		await debounceSearch();
		expect(searchFiles).toHaveBeenCalledTimes(2);
		expect(document.querySelector('[role="dialog"]:not([hidden])')).toBeNull();
		await type("@new");
		await act(async () => resolveOld({ files: [{ path: "old.ts" }] }));
		expect(document.body.textContent).not.toContain("old.ts");
		await press("Enter");
		expect(prompt.value).toBe("@new");
		await debounceSearch();
		await press("Enter");
		expect(prompt.value).toBe('@"/new file.ts" ');
	});

	it("delays loading feedback for a slow mention and shows empty results only after it resolves", async () => {
		vi.useFakeTimers();
		let finish!: (result: { files: [] }) => void;
		searchFiles.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
		await act(async () => root.render(<TaskPromptComposer value="@file" onValueChange={vi.fn()} projectId="p" />));
		const prompt = container.querySelector("textarea")!;
		await act(async () => {
			prompt.setSelectionRange(5, 5);
			prompt.click();
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(299);
		});
		expect(document.querySelector('[role="dialog"]:not([hidden])')).toBeNull();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1);
		});
		expect(document.querySelector('[role="dialog"]:not([hidden])')?.textContent).toContain("Loading files...");
		await act(async () => finish({ files: [] }));
		expect(document.body.textContent).toContain("No matching files.");
		expect(document.body.textContent).not.toContain("Loading files...");
	});

	it.each(["Tab", "Enter"])("checks the live caret before accepting a file with %s", async (key) => {
		vi.useFakeTimers();
		searchFiles.mockResolvedValueOnce({ files: [{ path: "file.ts" }] });
		const onValueChange = vi.fn();
		await act(async () =>
			root.render(<TaskPromptComposer value="@file" onValueChange={onValueChange} projectId="p" />),
		);
		const prompt = container.querySelector("textarea")!;
		await act(async () => {
			prompt.setSelectionRange(5, 5);
			prompt.click();
		});
		await debounceSearch();
		expect(document.body.textContent).toContain("file.ts");
		await act(async () => {
			prompt.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
			// jsdom does not perform the native caret movement. No Home keyup yet.
			prompt.setSelectionRange(0, 0);
			prompt.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
		});
		expect(onValueChange).not.toHaveBeenCalled();
		expect(document.body.textContent).not.toContain("file.ts");
	});

	it("accepts only the new destination's files when the old search replies last", async () => {
		vi.useFakeTimers();
		let resolveOld!: (result: { files: { path: string }[] }) => void;
		searchFiles
			.mockReturnValueOnce(new Promise((resolve) => (resolveOld = resolve)))
			.mockResolvedValueOnce({ files: [{ path: "new.ts" }] });
		const onValueChange = vi.fn();
		const render = (projectId: string) =>
			act(async () =>
				root.render(<TaskPromptComposer value="@file" onValueChange={onValueChange} projectId={projectId} />),
			);
		await render("old");
		const prompt = container.querySelector("textarea")!;
		await act(async () => {
			prompt.setSelectionRange(5, 5);
			prompt.click();
		});
		await debounceSearch();
		await render("new");
		await debounceSearch();
		expect(document.body.textContent).toContain("new.ts");
		await act(async () => resolveOld({ files: [{ path: "old.ts" }] }));
		await act(async () => prompt.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })));
		expect(onValueChange).toHaveBeenCalledExactlyOnceWith("@/new.ts ");
	});

	it("opens the image picker from the toolbar and adds the chosen image", async () => {
		const onImagesChange = vi.fn((update: React.SetStateAction<TaskImage[]>) =>
			typeof update === "function" ? update([]) : update,
		);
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
			expect(onImagesChange).toHaveReturnedWith([
				expect.objectContaining({ name: "screenshot.png", mimeType: "image/png" }),
			]),
		);
	});
});
