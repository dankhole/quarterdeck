import { SearchQuery } from "@codemirror/search";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceEditorProps } from "@/components/editor/source-editor";
import type { RuntimeFileContentResponse } from "@/runtime/types";
import { FileFinderOverlay } from "./file-finder-overlay";
import type { PreviewSearchOptions } from "./search-preview-editor";
import { SearchResultPreview } from "./search-result-preview";
import { TextSearchOverlay } from "./text-search-overlay";

const { getContent, searchFiles, searchText, editor, pane } = vi.hoisted(() => ({
	getContent: vi.fn(),
	searchFiles: vi.fn(),
	searchText: vi.fn(),
	editor: vi.fn(),
	pane: { width: 0 },
}));
vi.mock("@/utils/react-use", async (original) => ({
	...(await original<Record<string, unknown>>()),
	useMeasure: () => {
		const [target, setTarget] = useState<Element | null>(null);
		return [setTarget, { width: target?.tagName === "SECTION" ? pane.width : 0 }];
	},
}));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		project: {
			getFileContent: { query: getContent },
			searchFiles: { query: searchFiles },
			searchText: { query: searchText },
		},
	}),
}));
vi.mock("@/components/editor/source-editor", () => ({
	SourceEditor: (props: SourceEditorProps) => {
		editor(props);
		return <pre data-testid="preview-source">{props.value}</pre>;
	},
}));
const scope = { taskId: null };
function content(text: string): RuntimeFileContentResponse {
	return { content: text, binary: false, language: "typescript", size: text.length, truncated: false };
}
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
describe("search preview", () => {
	let container: HTMLDivElement;
	let root: Root;
	beforeEach(() => {
		vi.clearAllMocks();
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		getContent.mockResolvedValue(content("preview"));
		pane.width = 800;
		Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { value: vi.fn(), configurable: true });
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});
	it("wraps only a narrow text-search preview and keeps scrolling to the match", async () => {
		getContent.mockResolvedValue(content("before needle after"));
		const query = { search: "needle", caseSensitive: true, regexp: true };
		const match = { lineText: "before needle after", range: { start: 7, end: 13 } };
		const render = (width: number, previewSearch?: PreviewSearchOptions) =>
			act(async () => {
				pane.width = width;
				root.render(
					<SearchResultPreview
						projectId="p"
						searchScope={scope}
						path="a.ts"
						line={1}
						match={match}
						previewSearch={previewSearch}
					/>,
				);
			});
		await render(719, query);
		await act(async () => vi.dynamicImportSettled());
		const range = { start: { line: 0, character: 7 }, end: { line: 0, character: 13 } };
		expect(editor).toHaveBeenLastCalledWith(
			expect.objectContaining({
				wordWrap: true,
				centerRangeHorizontally: false,
				scrollToRange: range,
				previewSearch: expect.objectContaining({ ...query, literal: true }),
			}),
		);
		expect(editor.mock.lastCall?.[0].previewSearch).toBeInstanceOf(SearchQuery);
		expect(container.querySelector("[data-match-line]")?.getAttribute("data-match-line")).toBe("1");
		await render(720, query);
		expect(editor).toHaveBeenLastCalledWith(
			expect.objectContaining({ wordWrap: false, centerRangeHorizontally: true, scrollToRange: range }),
		);
		await render(400);
		expect(editor).toHaveBeenLastCalledWith(expect.objectContaining({ wordWrap: false, previewSearch: undefined }));
	});

	it("skips reads and the editor while hidden, then loads the current highlight when visible", async () => {
		const hidden = deferred<RuntimeFileContentResponse>();
		getContent.mockReturnValueOnce(hidden.promise);
		const render = (width: number, path: string) =>
			act(async () => {
				pane.width = width;
				root.render(<SearchResultPreview projectId="p" searchScope={scope} path={path} />);
			});
		await render(0, "a.ts");
		await render(0, "b.ts");
		expect(getContent).not.toHaveBeenCalled();
		expect(editor).not.toHaveBeenCalled();
		await render(400, "b.ts");
		expect(getContent).toHaveBeenCalledWith(expect.objectContaining({ path: "b.ts" }), expect.anything());
		const signal = getContent.mock.calls[0]?.[1].signal as AbortSignal;
		await render(0, "b.ts");
		expect(signal.aborted).toBe(true);
		await act(async () => hidden.resolve(content("stale hidden response")));
		expect(editor).not.toHaveBeenCalled();
		await render(400, "c.ts");
		await act(async () => vi.dynamicImportSettled());
		expect(editor).toHaveBeenLastCalledWith(expect.objectContaining({ path: "c.ts", value: "preview" }));
		await render(0, "c.ts");
		expect(container.querySelector('[data-testid="preview-source"]')).toBeNull();
		expect(getContent).toHaveBeenCalledTimes(2);
	});

	it("restarts the hover delay when returning to a previously ready file", async () => {
		vi.useFakeTimers();
		const render = (path: string, defer: boolean) =>
			act(async () => {
				root.render(<SearchResultPreview projectId="p" searchScope={scope} path={path} defer={defer} />);
			});
		await render("a.ts", false);
		await act(async () => vi.dynamicImportSettled());
		expect(getContent).toHaveBeenCalledTimes(1);
		for (let i = 0; i < 2; i += 1) {
			await render("b.ts", true);
			await act(async () => vi.advanceTimersByTimeAsync(30));
			await render("a.ts", true);
			await act(async () => vi.advanceTimersByTimeAsync(30));
			expect(getContent).toHaveBeenCalledTimes(1);
		}
		await act(async () => vi.advanceTimersByTimeAsync(50));
		expect(getContent.mock.calls.map(([request]) => request.path)).toEqual(["a.ts", "a.ts"]);
		expect(editor).toHaveBeenLastCalledWith(expect.objectContaining({ path: "a.ts" }));
	});

	it("fences stale responses and aborts when path or scope changes", async () => {
		const old = deferred<RuntimeFileContentResponse>();
		getContent.mockReturnValueOnce(old.promise);
		await act(async () => root.render(<SearchResultPreview projectId="p" searchScope={scope} path="old.ts" />));
		const signal = getContent.mock.calls[0]?.[1].signal as AbortSignal;
		await act(async () =>
			root.render(
				<SearchResultPreview
					projectId="p"
					searchScope={{ taskId: "task", baseRef: "main", ref: "feature" }}
					path="new.ts"
					line={42}
				/>,
			),
		);
		expect(signal.aborted).toBe(true);
		expect(getContent).toHaveBeenLastCalledWith(
			{ taskId: "task", baseRef: "main", ref: "feature", path: "new.ts" },
			expect.anything(),
		);
		await act(async () => old.resolve(content("stale")));
		await act(async () => vi.dynamicImportSettled());
		expect(container.textContent).not.toContain("stale");
		expect(editor).toHaveBeenLastCalledWith(
			expect.objectContaining({ path: "new.ts", scrollToLine: 42, readOnly: true }),
		);
	});
	it("detects a preview grammar from its filename rather than a coarse runtime hint", async () => {
		getContent.mockResolvedValueOnce({ ...content("$color: red;"), language: "css" });
		await act(async () => root.render(<SearchResultPreview projectId="p" searchScope={scope} path="theme.scss" />));
		await act(async () => vi.dynamicImportSettled());
		expect(editor).toHaveBeenLastCalledWith(expect.objectContaining({ path: "theme.scss", language: "" }));
	});

	it("shows bounded, binary, and failed preview states", async () => {
		getContent.mockResolvedValueOnce({ ...content("partial"), truncated: true });
		await act(async () => root.render(<SearchResultPreview projectId="p" searchScope={scope} path="big.ts" />));
		expect(container.textContent).toContain("Preview truncated");
		getContent.mockResolvedValueOnce({ ...content(""), binary: true });
		await act(async () => root.render(<SearchResultPreview projectId="p" searchScope={scope} path="image.png" />));
		expect(container.textContent).toContain("Binary file");
		getContent.mockRejectedValueOnce(new Error("missing"));
		await act(async () => root.render(<SearchResultPreview projectId="p" searchScope={scope} path="missing.ts" />));
		expect(container.textContent).toContain("Unable to load preview");
	});
	async function type(input: HTMLInputElement, value: string) {
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	}
	async function key(input: HTMLInputElement, value: string) {
		await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true })));
	}
	it("previews file keyboard and hover highlights without navigating or stealing focus", async () => {
		vi.useFakeTimers();
		searchFiles.mockResolvedValue({
			files: [
				{ name: "a.ts", path: "a.ts" },
				{ name: "b.ts", path: "src/b.ts" },
			],
		});
		const onSelect = vi.fn();
		await act(async () =>
			root.render(
				<FileFinderOverlay
					projectId="p"
					searchScope={scope}
					workspaceLabel="p / Project files"
					onSelect={onSelect}
					onDismiss={() => {}}
				/>,
			),
		);
		const input = container.querySelector("input")!;
		await type(input, "ts");
		await act(async () => vi.advanceTimersByTimeAsync(150));
		await act(async () => vi.dynamicImportSettled());
		expect(editor).toHaveBeenLastCalledWith(expect.objectContaining({ path: "a.ts" }));
		await key(input, "ArrowDown");
		expect(editor).toHaveBeenLastCalledWith(expect.objectContaining({ path: "src/b.ts" }));
		const markedResults = container.querySelectorAll('[role="option"][aria-selected="true"]');
		expect(markedResults).toHaveLength(1);
		expect(markedResults[0]?.textContent).toBe("b.tssrc/");
		expect(markedResults[0]?.getAttribute("aria-label")).toBe("src/b.ts");
		expect(markedResults[0]?.getAttribute("title")).toBe("src/b.ts");
		expect(markedResults[0]?.closest(".bg-panel")).not.toBeNull();
		expect(container.querySelector(".bg-search-preview.border-l")).not.toBeNull();
		expect(container.querySelector('[role="option"][aria-label="a.ts"]')?.textContent).toBe("a.ts");
		expect(input.getAttribute("aria-activedescendant")).toBe(markedResults[0]?.id);
		expect(document.activeElement).toBe(input);
		expect(onSelect).not.toHaveBeenCalled();
		const first = [...container.querySelectorAll("span")].find((node) => node.textContent === "a.ts")!;
		await act(async () => first.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
		expect(getContent).toHaveBeenCalledTimes(2);
		await act(async () => vi.advanceTimersByTimeAsync(100));
		expect(editor).toHaveBeenLastCalledWith(expect.objectContaining({ path: "a.ts" }));
		await key(input, "Enter");
		expect(onSelect).toHaveBeenCalledWith("a.ts");
		await act(async () =>
			root.render(
				<FileFinderOverlay
					projectId="other"
					searchScope={scope}
					workspaceLabel="other / Project files"
					onSelect={onSelect}
					onDismiss={() => {}}
				/>,
			),
		);
		expect(container.querySelector("input")?.value).toBe("");
		expect(container.querySelector('[data-testid="preview-source"]')).toBeNull();
	});
	it("reads only the settled mouse highlight while keeping keyboard selection and reads immediate", async () => {
		vi.useFakeTimers();
		searchFiles.mockResolvedValue({ files: ["a.ts", "b.ts", "c.ts", "d.ts"].map((path) => ({ name: path, path })) });
		const onSelect = vi.fn();
		await act(async () =>
			root.render(
				<FileFinderOverlay
					projectId="p"
					searchScope={scope}
					workspaceLabel="p / Project files"
					initialQuery="ts"
					onSelect={onSelect}
					onDismiss={() => {}}
				/>,
			),
		);
		await act(async () => vi.advanceTimersByTimeAsync(150));
		const input = container.querySelector("input")!;
		const hover = (path: string) =>
			act(async () =>
				container
					.querySelector(`[aria-label="${path}"]`)
					?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })),
			);
		await hover("b.ts");
		await act(async () => vi.advanceTimersByTimeAsync(40));
		await hover("c.ts");
		expect(container.querySelector('[aria-selected="true"]')?.getAttribute("aria-label")).toBe("c.ts");
		await act(async () => vi.advanceTimersByTimeAsync(40));
		expect(getContent).toHaveBeenCalledTimes(1);
		await act(async () => vi.advanceTimersByTimeAsync(40));
		expect(getContent.mock.calls.map(([request]) => request.path)).toEqual(["a.ts", "c.ts"]);
		await hover("a.ts");
		await key(input, "ArrowDown");
		expect(getContent.mock.calls.map(([request]) => request.path)).toEqual(["a.ts", "c.ts", "b.ts"]);
		await hover("d.ts");
		await key(input, "Enter");
		expect(onSelect).toHaveBeenCalledWith("d.ts");
		expect(getContent).toHaveBeenCalledTimes(3);
		expect(document.activeElement).toBe(input);
	});

	it("focuses the query and restores the opener when Escape dismisses search", async () => {
		function Fixture() {
			const [open, setOpen] = useState(false);
			return (
				<>
					<button type="button" onClick={() => setOpen(true)}>
						Find files
					</button>
					{open && (
						<FileFinderOverlay
							projectId="p"
							workspaceLabel="p / Project files"
							searchScope={scope}
							onSelect={() => {}}
							onDismiss={() => setOpen(false)}
						/>
					)}
				</>
			);
		}
		await act(async () => root.render(<Fixture />));
		const opener = container.querySelector("button")!;
		opener.focus();
		await act(async () => opener.click());
		const input = container.querySelector("input")!;
		expect(document.activeElement).toBe(input);
		await key(input, "Escape");
		expect(container.querySelector('[role="dialog"]')).toBeNull();
		await vi.waitFor(() => expect(document.activeElement).toBe(opener));
	});

	it("discards an old file search during the next query's debounce", async () => {
		vi.useFakeTimers();
		const old = deferred<{ files: { name: string; path: string }[] }>();
		searchFiles.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ files: [] });
		await act(async () =>
			root.render(
				<FileFinderOverlay
					projectId="p"
					searchScope={scope}
					workspaceLabel="p / Project files"
					onSelect={() => {}}
					onDismiss={() => {}}
				/>,
			),
		);
		const input = container.querySelector("input")!;
		await type(input, "old");
		await act(async () => vi.advanceTimersByTimeAsync(150));
		await type(input, "new");
		await act(async () => old.resolve({ files: [{ path: "old.ts", name: "old.ts" }] }));
		expect(container.textContent).not.toContain("old.ts");
		expect(getContent).not.toHaveBeenCalled();
		await act(async () => vi.advanceTimersByTimeAsync(150));
	});

	it("centers text matches and only navigates on confirmation", async () => {
		const prefix = "previous identifier context ".repeat(8);
		const longLine = `${prefix}return { needle nextIdentifier otherValue trailingValue }`;
		const lines = Array.from({ length: 30 }, (_, index) => (index === 11 ? "needle" : index === 29 ? longLine : ""));
		getContent.mockResolvedValue(content(lines.join("\n")));
		searchText.mockResolvedValue({
			files: [
				{
					path: "a.ts",
					matches: [
						{ line: 12, content: "needle" },
						{ line: 30, content: longLine },
					],
				},
			],
			totalMatches: 2,
			truncated: false,
		});
		const onSelect = vi.fn();
		await act(async () =>
			root.render(
				<TextSearchOverlay
					projectId="p"
					searchScope={scope}
					workspaceLabel="p / Project files"
					onSelect={onSelect}
					onDismiss={() => {}}
				/>,
			),
		);
		const input = container.querySelector("input")!;
		await type(input, "needle");
		await key(input, "Enter");
		await key(input, "ArrowDown");
		await act(async () => vi.dynamicImportSettled());
		expect(editor).toHaveBeenLastCalledWith(
			expect.objectContaining({
				scrollToRange: { start: { line: 11, character: 0 }, end: { line: 11, character: 6 } },
				readOnly: true,
			}),
		);
		await key(input, "ArrowDown");
		expect(editor).toHaveBeenLastCalledWith(
			expect.objectContaining({
				scrollToRange: {
					start: { line: 29, character: prefix.length + "return { ".length },
					end: { line: 29, character: prefix.length + "return { needle".length },
				},
				previewSearch: expect.objectContaining({ search: "needle" }),
				centerRangeHorizontally: true,
				focusOnScrollToRange: false,
			}),
		);
		const markedResults = container.querySelectorAll('[role="option"][aria-selected="true"]');
		expect(markedResults).toHaveLength(1);
		expect(markedResults[0]?.textContent).toContain("30");
		expect(markedResults[0]?.closest(".bg-panel")).not.toBeNull();
		expect(container.querySelector(".bg-search-preview.border-l")).not.toBeNull();
		expect(markedResults[0]?.classList.contains("text-search-text-secondary")).toBe(true);
		expect(markedResults[0]?.classList.contains("aria-selected:text-search-selected-text")).toBe(true);
		const snippet = container.querySelector(".kb-search-result-selected .text-search-text-detail");
		expect(snippet?.textContent).toBe("…return { needle nextIdentifier…");
		expect(snippet?.querySelector("mark")?.textContent).toBe("needle");
		expect(input.getAttribute("aria-activedescendant")).toBe(markedResults[0]?.id);
		expect(container.querySelector("[data-match-line]")?.getAttribute("data-match-line")).toBe("30");
		expect(container.querySelector('[role="status"]')?.textContent).toBe("2 matches in 1 file");
		expect(getContent).toHaveBeenCalledTimes(1);
		expect(onSelect).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(input);
		await key(input, "Enter");
		expect(onSelect).toHaveBeenCalledWith("a.ts", 30);
		const earlierMatch = container.querySelector('[role="option"][aria-selected="false"]');
		await act(async () => earlierMatch?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
		expect(container.querySelector("[data-match-line]")?.getAttribute("data-match-line")).toBe("12");
		expect(getContent).toHaveBeenCalledTimes(1);
	});
});
