import { undo, undoDepth } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	MarkdownDocumentBridge,
	MarkdownDocumentCommand,
	MarkdownDocumentLoadResult,
	MarkdownDocumentSaveResult,
} from "../../../src/shared/markdown-document-contract";
import { MarkdownDocumentWindow } from "./markdown-document-window";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((finish) => {
		resolve = finish;
	});
	return { promise, resolve };
}

const original = { name: "notes.md", untitled: false };
const loaded: MarkdownDocumentLoadResult = { kind: "loaded", document: { ...original, content: "Original" } };
const saved: MarkdownDocumentSaveResult = { kind: "saved", document: original };

function fixtureBridge() {
	const commands = new Set<(command: MarkdownDocumentCommand) => void>();
	const bridge = {
		load: vi.fn<MarkdownDocumentBridge["load"]>().mockResolvedValue(loaded),
		save: vi.fn<MarkdownDocumentBridge["save"]>().mockResolvedValue(saved),
		reload: vi.fn<MarkdownDocumentBridge["reload"]>().mockResolvedValue(loaded),
		setDirty: vi.fn<MarkdownDocumentBridge["setDirty"]>().mockReturnValue(true),
		onCommand: vi.fn<MarkdownDocumentBridge["onCommand"]>((listener) => {
			commands.add(listener);
			return () => commands.delete(listener);
		}),
	};
	return {
		bridge,
		commands,
		emit: async (command: MarkdownDocumentCommand) => {
			await act(async () => {
				for (const listener of commands) listener(command);
			});
		},
	};
}

function button(label: string, scope: ParentNode = document): HTMLButtonElement {
	const match = Array.from(scope.querySelectorAll("button")).find(
		(candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent)?.trim() === label,
	);
	if (!match) throw new Error(`Missing button: ${label}`);
	return match;
}

function replaceText(view: EditorView, text: string): void {
	act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }));
}

async function click(target: HTMLButtonElement): Promise<void> {
	await act(async () => target.click());
}

function drop(view: EditorView, files: File[], text: string): MouseEvent {
	const event = new MouseEvent("drop", { bubbles: true, cancelable: true });
	Object.defineProperty(event, "dataTransfer", {
		value: { files, getData: (format: string) => (format === "Text" ? text : "") },
	});
	act(() => view.contentDOM.dispatchEvent(event));
	return event;
}

describe("Markdown document window", () => {
	let host: HTMLDivElement;
	let root: Root;
	let fixture: ReturnType<typeof fixtureBridge>;
	const onCaughtError = vi.fn();

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		// jsdom does not implement layout measurement. Keep the real editor and its transactions.
		vi.spyOn(EditorView.prototype, "requestMeasure").mockImplementation(() => {});
		host = document.createElement("div");
		document.body.append(host);
		onCaughtError.mockClear();
		root = createRoot(host, { onCaughtError });
		fixture = fixtureBridge();
	});

	afterEach(() => {
		act(() => root.unmount());
		expect(fixture.commands.size).toBe(0);
		host.remove();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	async function render(): Promise<EditorView> {
		await act(async () =>
			root.render(
				<StrictMode>
					<MarkdownDocumentWindow bridge={fixture.bridge} />
				</StrictMode>,
			),
		);
		expect(fixture.bridge.load).toHaveBeenCalledTimes(1);
		expect(fixture.commands.size).toBe(1);
		return currentView();
	}

	function currentView(): EditorView {
		const editor = host.querySelector<HTMLElement>(".cm-editor");
		const view = editor && EditorView.findFromDOM(editor);
		if (!view) throw new Error("The Markdown editor did not mount");
		return view;
	}

	it("rejects an unacknowledged edit before CodeMirror mutates the clean buffer and honors native locks", async () => {
		const { bridge, emit } = fixture;
		const view = await render();
		bridge.setDirty.mockImplementationOnce(() => {
			expect(view.state.sliceDoc()).toBe("Original");
			return false;
		});
		replaceText(view, "Rejected");
		expect(view.state.sliceDoc()).toBe("Original");
		expect(undoDepth(view.state)).toBe(0);
		expect(bridge.setDirty).toHaveBeenCalledExactlyOnceWith(true);
		expect(view.state.readOnly).toBe(true);
		expect(button("Save As").disabled).toBe(true);
		expect(button("Reload from Disk").disabled).toBe(true);
		await emit({ kind: "save-as" });
		expect(bridge.save).not.toHaveBeenCalled();

		await emit({ kind: "locked", value: false });
		replaceText(view, "Accepted");
		expect(button("Save").disabled).toBe(false);
		await emit({ kind: "locked", value: true });
		replaceText(view, "Blocked while already dirty");
		expect(view.state.sliceDoc()).toBe("Accepted");
		expect(bridge.setDirty.mock.calls).toEqual([[true], [true]]);
		await emit({ kind: "locked", value: false });
		act(() => expect(undo(view)).toBe(true));
		expect(bridge.setDirty).toHaveBeenLastCalledWith(false);
		expect(view.state.sliceDoc()).toBe("Original");
		expect(button("Save").disabled).toBe(true);
	});

	it("saves a native command snapshot without clearing newer edits and switches paths after Save As", async () => {
		const { bridge, emit } = fixture;
		const view = await render();
		const pending = deferred<MarkdownDocumentSaveResult>();
		bridge.save.mockReturnValueOnce(pending.promise);
		replaceText(view, "First edit");
		await emit({ kind: "save" });
		expect(bridge.save).toHaveBeenCalledExactlyOnceWith("First edit", false);
		expect(button("Reload from Disk").disabled).toBe(true);
		replaceText(view, "Second edit");
		await emit({ kind: "save-as" });
		expect(bridge.save).toHaveBeenCalledTimes(1);

		await act(async () => pending.resolve(saved));
		expect(bridge.setDirty.mock.calls).toEqual([[true]]);
		expect(view.state.sliceDoc()).toBe("Second edit");
		expect(host.querySelector('[role="status"]')?.textContent).toContain("Newer edits are unsaved");
		bridge.save.mockResolvedValueOnce({ kind: "saved", document: { name: "copy.markdown", untitled: false } });
		await emit({ kind: "save-as" });
		expect(bridge.save).toHaveBeenLastCalledWith("Second edit", true);
		expect(bridge.setDirty.mock.calls).toEqual([[true], [false]]);
		expect(host.querySelector("h1")?.textContent).toBe("copy.markdown");
		expect(currentView()).toBe(view);
	});

	it("keeps the window dirty when undo during Save would leave the draft different from the written snapshot", async () => {
		const { bridge } = fixture;
		const view = await render();
		const pending = deferred<MarkdownDocumentSaveResult>();
		bridge.save.mockReturnValueOnce(pending.promise);
		replaceText(view, "Snapshot");
		await click(button("Save"));
		act(() => expect(undo(view)).toBe(true));
		expect(view.state.sliceDoc()).toBe("Original");
		expect(bridge.setDirty.mock.calls).toEqual([[true]]);
		await act(async () => pending.resolve(saved));
		expect(bridge.setDirty.mock.calls).toEqual([[true]]);
		await click(button("Save"));
		expect(bridge.save).toHaveBeenLastCalledWith("Original", false);
		expect(bridge.setDirty.mock.calls).toEqual([[true], [false]]);
	});

	it("reconciles a completed save after native unlock and cancels any reload confirmation on later lock", async () => {
		const { bridge, emit } = fixture;
		const view = await render();
		const pending = deferred<MarkdownDocumentSaveResult>();
		bridge.save.mockReturnValueOnce(pending.promise);
		replaceText(view, "Pending save");
		await click(button("Save"));
		await emit({ kind: "locked", value: true });
		await act(async () => pending.resolve(saved));
		expect(view.state.sliceDoc()).toBe("Pending save");
		expect(bridge.setDirty.mock.calls).toEqual([[true]]);
		await emit({ kind: "locked", value: false });
		expect(bridge.setDirty.mock.calls).toEqual([[true], [false]]);
		expect(button("Save").disabled).toBe(true);

		await click(button("Reload from Disk"));
		expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
		await emit({ kind: "locked", value: true });
		await emit({ kind: "locked", value: false });
		expect(document.querySelector('[role="alertdialog"]')).toBeNull();
		expect(bridge.reload).not.toHaveBeenCalled();
	});

	it("preserves a conflicted draft until a confirmed successful reload and abandons stale undo history", async () => {
		const { bridge, emit } = fixture;
		const view = await render();
		replaceText(view, "Draft to preserve");
		bridge.save.mockResolvedValueOnce({ kind: "conflict" });
		await click(button("Save"));
		expect(host.querySelector('[role="alert"]')?.textContent).toContain("The file changed on disk");
		expect(view.state.sliceDoc()).toBe("Draft to preserve");
		bridge.save.mockResolvedValueOnce({ kind: "cancelled" });
		await click(button("Save As"));
		expect(host.querySelector('[role="alert"]')?.textContent).toContain("The file changed on disk");

		await click(button("Reload from Disk"));
		expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("unsaved edits will be discarded");
		await click(button("Cancel"));
		expect(bridge.reload).not.toHaveBeenCalled();
		expect(view.state.sliceDoc()).toBe("Draft to preserve");

		const pending = deferred<MarkdownDocumentLoadResult>();
		bridge.reload.mockReturnValueOnce(pending.promise);
		await click(button("Reload from Disk"));
		await click(button("Reload from Disk", document.querySelector('[role="alertdialog"]')!));
		expect(bridge.reload).toHaveBeenCalledTimes(1);
		replaceText(view, "Blocked during reload");
		await emit({ kind: "save-as" });
		expect(bridge.save).toHaveBeenCalledTimes(2);
		expect(view.state.sliceDoc()).toBe("Draft to preserve");
		await act(async () => pending.resolve({ kind: "failed" }));
		expect(view.state.readOnly).toBe(false);
		expect(undoDepth(view.state)).toBe(1);
		expect(bridge.setDirty.mock.calls).toEqual([[true]]);

		bridge.reload.mockResolvedValueOnce({ kind: "loaded", document: { ...original, content: "Updated on disk" } });
		await click(button("Reload from Disk"));
		await click(button("Reload from Disk", document.querySelector('[role="alertdialog"]')!));
		expect(currentView().state.sliceDoc()).toBe("Updated on disk");
		expect(undoDepth(currentView().state)).toBe(0);
		expect(host.querySelector('[role="alert"]')).toBeNull();
		expect(bridge.setDirty.mock.calls).toEqual([[true], [false]]);
	});

	it("keeps a draft savable and restores its editor when deeply nested Markdown defeats the preview", async () => {
		const { bridge } = fixture;
		const view = await render();
		const draft = `${"> ".repeat(5_000)}Deeply nested Markdown`;
		replaceText(view, draft);

		await click(button("Preview"));
		expect(onCaughtError).toHaveBeenCalledWith(expect.any(RangeError), expect.anything());
		expect(host.querySelector('[aria-label="Markdown preview"] [role="alert"]')?.textContent).toContain(
			"This document could not be previewed.",
		);
		expect(currentView()).toBe(view);
		await click(button("Save"));
		expect(bridge.save).toHaveBeenCalledExactlyOnceWith(draft, false);

		await click(button("Preview"));
		expect(view.dom.closest("[hidden]")).toBeNull();
		expect(view.state.sliceDoc()).toBe(draft);
		expect(undoDepth(view.state)).toBe(1);
		replaceText(view, "# Fixed source");
		await click(button("Preview"));
		expect(host.querySelector('[aria-label="Markdown preview"] h1')?.textContent).toBe("Fixed source");
	});

	it("normalizes a mixed-newline paste without replacing the editor, its caret, or its undo history", async () => {
		const { bridge } = fixture;
		const view = await render();
		act(() => view.dispatch({ selection: { anchor: 3 } }));
		const paste = new Event("paste", { bubbles: true, cancelable: true });
		Object.defineProperty(paste, "clipboardData", {
			value: { getData: (format: string) => (format === "text/plain" ? "A\r\nB\nC\r\nD" : "") },
		});
		act(() => view.contentDOM.dispatchEvent(paste));

		const draft = "OriA\nB\nC\nDginal";
		expect(paste.defaultPrevented).toBe(true);
		expect(currentView()).toBe(view);
		expect(view.state.sliceDoc()).toBe(draft);
		expect(view.state.doc.lines).toBe(4);
		expect(view.state.selection.main.head).toBe("OriA\nB\nC\nD".length);
		expect(undoDepth(view.state)).toBe(1);
		await click(button("Save"));
		expect(bridge.save).toHaveBeenCalledExactlyOnceWith(draft, false);

		act(() => expect(undo(view)).toBe(true));
		expect(currentView()).toBe(view);
		expect(view.state.sliceDoc()).toBe("Original");
		expect(view.state.selection.main.head).toBe(3);
	});

	it("rejects dropped files before reading them but still inserts dropped text", async () => {
		const { bridge } = fixture;
		const view = await render();
		const readAsText = vi.spyOn(FileReader.prototype, "readAsText").mockImplementation(() => {});
		vi.spyOn(view, "posAtCoords").mockReturnValue(view.state.doc.length);

		const file = new File(["File contents"], "elsewhere.txt");
		expect(drop(view, [file], "File fallback text").defaultPrevented).toBe(true);
		expect(readAsText).not.toHaveBeenCalled();
		expect(view.state.sliceDoc()).toBe("Original");
		expect(bridge.setDirty).not.toHaveBeenCalled();

		expect(drop(view, [], " dropped text").defaultPrevented).toBe(true);
		expect(view.state.sliceDoc()).toBe("Original dropped text");
		expect(bridge.setDirty).toHaveBeenCalledExactlyOnceWith(true);
		expect(readAsText).not.toHaveBeenCalled();
	});

	it("leaves the save shortcut unconsumed for the native menu", async () => {
		const { bridge, emit } = fixture;
		const view = await render();
		replaceText(view, "Draft");
		for (const modifiers of [{ metaKey: true }, { ctrlKey: true }]) {
			const key = new KeyboardEvent("keydown", { key: "s", ...modifiers, bubbles: true, cancelable: true });
			act(() => view.contentDOM.dispatchEvent(key));
			expect(key.defaultPrevented).toBe(false);
		}
		expect(bridge.save).not.toHaveBeenCalled();
		await emit({ kind: "save" });
		expect(bridge.save).toHaveBeenCalledExactlyOnceWith("Draft", false);
	});

	it("routes the first untitled Save to the picker and preserves the source editor across preview toggles", async () => {
		const { bridge } = fixture;
		bridge.load.mockResolvedValueOnce({
			kind: "loaded",
			document: { name: "Untitled.md", untitled: true, content: "" },
		});
		const view = await render();
		replaceText(view, "# Heading");
		await click(button("Preview"));
		expect(host.querySelector('[aria-label="Markdown preview"] h1')?.textContent).toBe("Heading");
		expect(view.dom.closest("[hidden]")).not.toBeNull();
		await click(button("Preview"));
		expect(currentView()).toBe(view);
		expect(undoDepth(view.state)).toBe(1);
		await click(button("Save"));
		expect(bridge.save).toHaveBeenCalledExactlyOnceWith("# Heading", true);
	});
});
