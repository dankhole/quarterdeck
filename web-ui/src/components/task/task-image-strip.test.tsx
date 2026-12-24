import { act, type FormEvent, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ProjectSyncContext, type ProjectSyncContextValue } from "@/providers/project-provider";
import type { TaskImage } from "@/types";
import { TaskImageStrip } from "./task-image-strip";
import { TaskPromptComposer } from "./task-prompt-composer";

const { fetchTaskImageData } = vi.hoisted(() => ({ fetchTaskImageData: vi.fn() }));
vi.mock("@/runtime/task-image-query", () => ({ fetchTaskImageData }));

const before: TaskImage = {
	id: "img-1",
	name: "replay-checkpoint-dashboard-state-before.png",
	mimeType: "image/png",
	data: "YQ==",
};
const after: TaskImage = { ...before, id: "img-2", name: "replay-checkpoint-dashboard-state-after.png" };
const middle: TaskImage = { ...before, id: "img-3", name: "checkpoint.png" };
const stored: TaskImage = {
	id: "stored",
	name: "saved-draft.png",
	mimeType: "image/png",
	sha256: "a".repeat(64),
	byteLength: 1,
};

function button(name: string, scope: ParentNode = document): HTMLButtonElement {
	const result = [...scope.querySelectorAll("button")].find((item) => item.getAttribute("aria-label") === name);
	if (!result) throw new Error(`Button not found: ${name}`);
	return result;
}

function keydown(target: HTMLElement, key: string, options?: KeyboardEventInit): boolean {
	return target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
}

describe("TaskImageStrip", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		fetchTaskImageData.mockReset();
	});

	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	});

	it("preserves the end of long names and keeps preview and remove separate from form submission", async () => {
		const onSubmit = vi.fn((event: FormEvent<HTMLFormElement>) => event.preventDefault());
		const onRemove = vi.fn();
		await act(async () =>
			root.render(
				<TooltipProvider>
					<form onSubmit={onSubmit}>
						<TaskImageStrip images={[before, after]} onRemoveImage={onRemove} />
					</form>
				</TooltipProvider>,
			),
		);

		const openBefore = button(`Preview ${before.name}`);
		const openAfter = button(`Preview ${after.name}`);
		const removeAfter = button(`Remove ${after.name}`);
		expect(openBefore.querySelector("bdi")?.textContent).toMatch(/-before\.png$/);
		expect(openAfter.querySelector("bdi")?.textContent).toMatch(/-after\.png$/);
		expect(openBefore.textContent).toBe(before.name);
		expect(openAfter.textContent).toBe(after.name);
		expect(openAfter.nextElementSibling).toBe(removeAfter);
		await act(async () => openBefore.click());
		const preview = document.querySelector('[role="dialog"]');
		expect(preview?.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,YQ==");
		expect(preview?.querySelector("img")?.getAttribute("alt")).toBe(before.name);
		expect(onRemove).not.toHaveBeenCalled();
		expect(fetchTaskImageData).not.toHaveBeenCalled();

		await act(async () => button("Close dialog").click());
		await vi.waitFor(() => expect(document.activeElement).toBe(openBefore));
		await act(async () => removeAfter.click());
		expect(onRemove).toHaveBeenCalledExactlyOnceWith(after.id);
		expect(onSubmit).not.toHaveBeenCalled();
		expect(document.querySelector('[role="dialog"]')).toBeNull();
	});

	it("closes only the top dialog with Escape, restores focus, and blocks task submit shortcuts", async () => {
		const onParentOpenChange = vi.fn();
		const documentHotkey = vi.fn();
		document.addEventListener("keydown", documentHotkey);
		try {
			await act(async () =>
				root.render(
					<TooltipProvider>
						<Dialog open onOpenChange={onParentOpenChange}>
							<DialogHeader title="New task" />
							<TaskImageStrip images={[before]} onRemoveImage={vi.fn()} />
						</Dialog>
					</TooltipProvider>,
				),
			);
			const open = button(`Preview ${before.name}`);
			const remove = button(`Remove ${before.name}`);
			await act(async () => open.focus());
			expect(keydown(open, "Enter", { metaKey: true, shiftKey: true })).toBe(false);
			expect(keydown(remove, "Enter", { ctrlKey: true, altKey: true })).toBe(false);
			expect(documentHotkey).not.toHaveBeenCalled();
			// jsdom does not synthesize the click after a native keyboard button activation.
			expect(keydown(open, "Enter")).toBe(true);
			await act(async () => open.click());
			const [parent, preview] = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')];
			if (!parent || !preview) throw new Error("Expected the image preview above New task");
			const close = button("Close dialog", preview);
			expect(document.activeElement).toBe(close);
			documentHotkey.mockClear();
			expect(keydown(close, "Enter", { ctrlKey: true })).toBe(false);
			expect(documentHotkey).not.toHaveBeenCalled();
			await act(async () => expect(keydown(close, "Escape")).toBe(false));
			expect(preview.isConnected).toBe(false);
			expect(parent.isConnected).toBe(true);
			expect(onParentOpenChange).not.toHaveBeenCalled();
			await vi.waitFor(() => expect(document.activeElement).toBe(open));
		} finally {
			document.removeEventListener("keydown", documentHotkey);
		}
	});

	it.each([
		{ position: "middle", images: [before, middle, after], removeImage: middle, nextImage: after, key: "Enter" },
		{ position: "last", images: [before, after], removeImage: after, nextImage: before, key: "Enter" },
		{ position: "only", images: [before], removeImage: before, nextImage: null, key: " " },
	])(
		"moves keyboard focus after removing the $position attachment",
		async ({ images, removeImage, nextImage, key }) => {
			const onSubmit = vi.fn();
			const onParentOpenChange = vi.fn();
			function Draft() {
				const [currentImages, setImages] = useState<TaskImage[]>(images);
				return (
					<TooltipProvider>
						<Dialog open onOpenChange={onParentOpenChange}>
							<DialogHeader title="New task" />
							<TaskPromptComposer
								value="Keep this draft"
								onValueChange={vi.fn()}
								images={currentImages}
								onImagesChange={setImages}
								onSubmit={onSubmit}
							/>
						</Dialog>
					</TooltipProvider>
				);
			}
			await act(async () => root.render(<Draft />));
			const remove = button(`Remove ${removeImage.name}`);
			await act(async () => {
				remove.focus();
				expect(document.activeElement).toBe(remove);
				expect(keydown(remove, key)).toBe(true);
				expect(remove.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }))).toBe(
					true,
				);
				// jsdom does not generate the native button click for Enter or Space.
				remove.click();
			});
			const expectedFocus = nextImage ? button(`Preview ${nextImage.name}`) : document.querySelector("textarea");
			expect(expectedFocus).not.toBeNull();
			expect(document.activeElement).toBe(expectedFocus);
			expect(remove.isConnected).toBe(false);
			expect(onSubmit).not.toHaveBeenCalled();
			expect(onParentOpenChange).not.toHaveBeenCalled();
		},
	);

	it("shows pending and missing states without reading a stored image again for the preview", async () => {
		const project = { boardProjectId: "draft-project" } as ProjectSyncContextValue;
		let resolveData!: (value: string | null) => void;
		fetchTaskImageData.mockReturnValue(new Promise<string | null>((resolve) => (resolveData = resolve)));
		await act(async () =>
			root.render(
				<ProjectSyncContext.Provider value={project}>
					<TooltipProvider>
						<TaskImageStrip images={[stored]} />
					</TooltipProvider>
				</ProjectSyncContext.Provider>,
			),
		);
		expect(container.querySelectorAll("button")).toHaveLength(1);
		await act(async () => button(`Preview ${stored.name}`).click());
		const preview = document.querySelector('[role="dialog"]');
		expect(preview?.querySelector('[role="status"]')?.textContent).toContain("Loading image");
		await act(async () => resolveData(null));
		expect(preview?.querySelector('[role="status"]')?.textContent).toContain("Image preview unavailable");
		expect(preview?.querySelector("img, a")).toBeNull();
		expect(fetchTaskImageData).toHaveBeenCalledExactlyOnceWith("draft-project", stored.sha256);
	});

	it("shows a content-free unavailable state when the browser cannot decode an image", async () => {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<TaskImageStrip images={[before]} />
				</TooltipProvider>,
			),
		);
		await act(async () => button(`Preview ${before.name}`).click());
		const preview = document.querySelector('[role="dialog"]');
		await act(async () => preview?.querySelector("img")?.dispatchEvent(new Event("error")));
		expect(preview?.querySelector('[role="status"]')?.textContent).toContain("Image preview unavailable");
		expect(document.querySelector("img, a")).toBeNull();
	});
});
