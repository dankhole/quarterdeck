import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceEditorProps } from "@/components/editor/source-editor";
import { TooltipProvider } from "@/components/ui/tooltip";
import { resolveFileBrowserScope } from "@/hooks/git/file-browser-scope";
import {
	clearCachedFileEditorTabs,
	getCachedFileEditorTabs,
	getFileEditorDrafts,
	getFileEditorReviewTarget,
	retireFileEditorScopes,
} from "@/hooks/git/file-editor-cache";
import type { RuntimeConflictFile } from "@/runtime/types";
import { LocalStorageKey } from "@/storage/local-storage-store";
import { ConflictResultEditor } from "./conflict-result-editor";

const query = vi.hoisted(() => vi.fn());
const save = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ project: { getFileContent: { query }, saveFileContent: { mutate: save } } }),
}));
vi.mock("@/components/app-toaster", () => ({ showAppToast: vi.fn() }));
vi.mock("@/components/editor/source-editor", () => ({
	SourceEditor: (props: SourceEditorProps) => (
		<textarea
			aria-label={props.readOnly ? "Source" : "Result"}
			data-language={props.language}
			data-path={props.path}
			value={props.value}
			readOnly={props.readOnly}
			onInput={(event) => props.onChange(event.currentTarget.value)}
		/>
	),
}));
const repository = { projectId: "p", taskId: "t", taskCreatedAt: 1, rootPath: "/synthetic/t", baseRef: "main" };
const scopeKey = resolveFileBrowserScope(repository).contentScopeKey;
const file = { path: "file.ts", baseContent: "base\n", oursContent: "ours\n", theirsContent: "theirs\n" };
function content(value: string, hash: string) {
	return {
		content: value,
		contentHash: hash,
		binary: false,
		truncated: false,
		language: "typescript",
		size: value.length,
		editable: true,
	};
}

describe("conflict result workspace", () => {
	let root: Root;
	let host: HTMLDivElement;
	const resolveFile = vi.fn(async () => ({ ok: true }));
	beforeEach(() => {
		(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		clearCachedFileEditorTabs();
		query.mockReset().mockResolvedValue(content("conflicted disk\n", "disk-hash"));
		save.mockReset();
		resolveFile.mockClear();
		host = document.createElement("div");
		document.body.append(host);
		root = createRoot(host);
	});
	afterEach(() => {
		act(() => root.unmount());
		host.remove();
		clearCachedFileEditorTabs();
		delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
	});
	async function render(conflictFile: RuntimeConflictFile = file) {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<ConflictResultEditor
						file={conflictFile}
						repository={repository}
						isMutating={false}
						resolveFile={resolveFile}
					/>
				</TooltipProvider>,
			);
		});
	}
	function button(label: string) {
		const found = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === label || button.getAttribute("aria-label") === label,
		);
		if (!found) throw new Error(`Missing ${label}`);
		return found;
	}
	async function click(label: string) {
		await act(async () => {
			button(label).click();
		});
	}
	it("uses filename detection for both conflict sources and results", async () => {
		query.mockResolvedValue({ ...content("$color: red;\n", "disk-hash"), language: "css" });
		await render({ ...file, path: "styles/theme.scss" });
		await click("Ours");
		const editors = [...host.querySelectorAll("textarea")];
		expect(editors).toHaveLength(2);
		for (const editor of editors) {
			expect(editor.dataset.path).toBe("styles/theme.scss");
			expect(editor.dataset.language).toBe("");
		}
	});

	it("shows Markdown conflict markers literally even when Markdown preview is enabled", async () => {
		const markers = "# Release notes\n\n<<<<<<< HEAD\nOurs\n=======\nTheirs\n>>>>>>> topic\n";
		window.localStorage.setItem(LocalStorageKey.FileBrowserMarkdownPreview, "true");
		try {
			query.mockResolvedValue({ ...content(markers, "conflict-hash"), language: "markdown" });
			await render({ ...file, path: "notes.md" });
			const result = host.querySelector<HTMLElement>("[data-conflict-result]");
			const editor = result?.querySelector<HTMLTextAreaElement>('textarea[aria-label="Result"]');
			expect(editor?.value).toBe(markers);
			expect(editor?.readOnly).toBe(false);
			expect(result?.querySelector(".kb-markdown-rendered, h1, blockquote")).toBeNull();
			await act(async () => {
				button("Editor actions").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
			});
			const menu = document.querySelector('[role="menu"]');
			expect(menu?.textContent).toContain("Reload file");
			expect(menu?.textContent).not.toMatch(/Show source|Preview markdown/);
			expect(window.localStorage.getItem(LocalStorageKey.FileBrowserMarkdownPreview)).toBe("true");
		} finally {
			window.localStorage.removeItem(LocalStorageKey.FileBrowserMarkdownPreview);
		}
	});

	it("names the read-only sources and editable worktree result", async () => {
		await render();
		const [sources, result] = host.querySelectorAll("h2");
		expect(sources?.textContent).toBe("Sources (read-only)");
		expect(result?.textContent).toBe("Worktree result (editable)");
		expect(host.querySelector("[data-conflict-result]")?.getAttribute("aria-labelledby")).toBe(result?.id);
		await click("Ours");
		expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Source"]')?.readOnly).toBe(true);
		expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Result"]')?.readOnly).toBe(false);
	});

	it("switches preview sources with an accessible edge instead of a competing primary action", async () => {
		await render();
		const source = button("Ours → Theirs");
		expect(source.getAttribute("aria-pressed")).toBe("true");
		expect(source.classList.contains("aria-pressed:border-accent")).toBe(true);
		expect(source.classList.contains("bg-action-primary")).toBe(false);
		await click("Base");
		expect(button("Base").getAttribute("aria-pressed")).toBe("true");
		expect(source.getAttribute("aria-pressed")).toBe("false");
		expect(host.querySelector("[data-conflict-source]")?.getAttribute("data-conflict-source")).toBe("base");
		expect(button("Stage & Mark Resolved").classList.contains("bg-action-primary")).toBe(true);
	});

	it("stages binary sources through Git even when the current worktree result is text", async () => {
		await render({ ...file, binary: true, theirsContent: "binary\0bytes" });
		expect(button("Use Theirs in Result").disabled).toBe(true);
		await click("Use Theirs in Result");
		expect(getCachedFileEditorTabs(scopeKey)[0]?.value).toBe("conflicted disk\n");
		await click("Use Theirs & Stage");
		expect(resolveFile).toHaveBeenCalledWith("file.ts", "theirs", "disk-hash");
		expect(save).not.toHaveBeenCalled();
	});
	it("does not replace a result with an empty string for a missing source", async () => {
		await render({ ...file, sourcesUnavailable: true, theirsContent: "" });
		expect(button("Use Theirs in Result").disabled).toBe(true);
		await click("Use Theirs in Result");
		expect(getCachedFileEditorTabs(scopeKey)[0]?.value).toBe("conflicted disk\n");
		expect(host.textContent).toContain("A conflict source is missing");
	});
	it("retains explicit complete-side resolution when the result exceeds the editor read limit", async () => {
		query.mockRejectedValue(new Error("File exceeds the read limit."));
		await render();
		expect(host.textContent).not.toContain("(editable)");
		expect(button("Stage & Mark Resolved").disabled).toBe(true);
		await click("Use Ours & Stage");
		expect(resolveFile).toHaveBeenCalledWith("file.ts", "ours", undefined);
	});
	it("choosing a source creates a dirty result, save does not stage, and stage uses the saved hash", async () => {
		await render();
		await click("Use Ours in Result");
		expect(getCachedFileEditorTabs(scopeKey)[0]?.value).toBe("ours\n");
		expect(save).not.toHaveBeenCalled();
		expect(resolveFile).not.toHaveBeenCalled();
		expect(button("Stage & Mark Resolved").disabled).toBe(true);
		save.mockResolvedValue(content("ours\n", "saved-hash"));
		await click("Save file");
		expect(save).toHaveBeenCalledWith({
			taskId: "t",
			baseRef: "main",
			path: "file.ts",
			content: "ours\n",
			expectedContentHash: "disk-hash",
		});
		expect(resolveFile).not.toHaveBeenCalled();
		await click("Stage & Mark Resolved");
		expect(resolveFile).toHaveBeenCalledWith("file.ts", "manual", "saved-hash");
	});
	it("preserves dirty content through source replacement, disk failure, navigation and scope retirement", async () => {
		await render();
		await click("Use Theirs in Result");
		await click("Use Ours in Result");
		expect(getFileEditorReviewTarget()).toEqual({ projectId: "p", taskId: "t" });
		expect(getCachedFileEditorTabs(scopeKey)[0]?.value).toBe("theirs\n");
		save.mockRejectedValue(new Error("File changed on disk. Reload before saving."));
		await click("Save file");
		expect(host.textContent).toContain("File changed on disk");
		expect(button("Stage & Mark Resolved").disabled).toBe(true);
		await act(async () => {
			root.render(null);
		});
		await render();
		expect((host.querySelector('textarea[aria-label="Result"]') as HTMLTextAreaElement).value).toBe("theirs\n");
		act(() => retireFileEditorScopes({ projectId: "p", taskId: "t" }));
		expect(getFileEditorDrafts("detached")).toMatchObject([{ detached: true, tab: { value: "theirs\n" } }]);
	});
});
