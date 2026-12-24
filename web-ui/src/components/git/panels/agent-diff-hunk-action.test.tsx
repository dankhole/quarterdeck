import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TaskAgentContextProvider } from "@/providers/task-agent-context-provider";
import type { RuntimeWorkdirFileChange } from "@/runtime/types";
import { createTestTaskSessionSummary } from "@/test-utils/task-session-factory";
import { SplitDiff } from "./diff-split";
import { UnifiedDiff } from "./diff-unified";
import { DiffViewerPanel } from "./diff-viewer-panel";

describe("diff hunk agent actions", () => {
	let root: Root;
	let container: HTMLDivElement;
	beforeEach(() => {
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
	});

	const askSelector = 'button[aria-label="Ask agent about this change"]';
	const renderSplitReview = async (file: RuntimeWorkdirFileChange, presentation: "inline" | "focused" = "inline") => {
		const sendInput = vi.fn(async () => ({ ok: true }));
		await act(async () =>
			root.render(
				<TooltipProvider>
					<TaskAgentContextProvider
						projectId="project"
						taskId="task"
						taskCreatedAt={1}
						taskTitle="Task"
						source="Task worktree"
						summary={null}
						sendInput={sendInput}
					>
						<DiffViewerPanel
							projectFiles={[file]}
							reviewScope={{
								repository: { projectId: "project", taskId: "task" },
								revisions: { kind: "compare", base: "base", head: "feature" },
							}}
							agentContextSource="Compare: base → feature"
							selectedPath={file.path}
							onSelectedPathChange={() => {}}
							comments={new Map()}
							onCommentsChange={() => {}}
							viewMode="split"
							presentation={presentation}
						/>
					</TaskAgentContextProvider>
				</TooltipProvider>,
			),
		);
		return sendInput;
	};

	it("puts a single split hunk action beside the file counts without toggling or sending", async () => {
		const sendInput = await renderSplitReview({
			path: "new.ts",
			status: "added",
			additions: 2,
			deletions: 0,
			oldText: null,
			newText: "first\nsecond\n",
		});
		const header = container.querySelector(".kb-diff-file-header")!;
		const collapse = header.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
		const ask = header.querySelector<HTMLButtonElement>(askSelector)!;
		expect(collapse.textContent).toContain("+2");
		expect(collapse.contains(ask)).toBe(false);
		expect(container.querySelectorAll(askSelector)).toHaveLength(1);
		expect(container.querySelector(".kb-diff-hunk-action")).toBeNull();
		await act(async () => ask.click());
		expect(collapse.getAttribute("aria-expanded")).toBe("true");
		expect(document.querySelector("pre")?.textContent).toContain("Source: Compare: base → feature");
		expect(document.querySelector("pre")?.textContent).toContain("+first\n+second");
		expect(sendInput).not.toHaveBeenCalled();
	});

	it("keeps separate split hunk actions and their exact context when changes are far apart", async () => {
		const middle = Array.from({ length: 28 }, (_, index) => `keep ${index}`).join("\n");
		await renderSplitReview({
			path: "edited.ts",
			status: "modified",
			additions: 2,
			deletions: 2,
			oldText: `before first\n${middle}\nbefore second`,
			newText: `after first\n${middle}\nafter second`,
		});
		expect(container.querySelector(`.kb-diff-file-header ${askSelector}`)).toBeNull();
		const buttons = container.querySelectorAll<HTMLButtonElement>(`.kb-diff-hunk-action ${askSelector}`);
		expect(buttons).toHaveLength(2);
		await act(async () => buttons[1]?.click());
		const captured = document.querySelector("pre")?.textContent;
		expect(captured).toContain("-before second\n+after second");
		expect(captured).not.toContain("after first");
	});

	it.each([
		{ status: "added", oldText: null, newText: "code\n", cue: "New file", side: 0 },
		{ status: "untracked", oldText: null, newText: "code\n", cue: "New file", side: 0 },
		{ status: "deleted", oldText: "code\n", newText: null, cue: "Deleted file", side: 1 },
		{ status: "modified", oldText: "", newText: "code\n", cue: null, side: 0 },
		{ status: "modified", oldText: "code\n", newText: "", cue: null, side: 1 },
	] as const)(
		"only removes hatching on an absent file side: $status, old $oldText",
		async ({ status, oldText, newText, cue, side }) => {
			await renderSplitReview({
				path: "code.ts",
				status,
				oldText,
				newText,
				additions: Number(side === 0),
				deletions: Number(side === 1),
			});
			const style = document.createElement("style");
			const moduleUrl = import.meta.url;
			style.textContent = readFileSync(new URL("../../../styles/diff.css", moduleUrl), "utf8");
			document.head.append(style);
			try {
				const columns = container.querySelectorAll(".kb-diff-split-grid-background-column");
				const emptySide = columns[side]!;
				expect(columns).toHaveLength(2);
				expect(emptySide.textContent).toBe(cue ?? "");
				expect(getComputedStyle(columns[1 - side]!).backgroundImage).toContain("repeating-linear-gradient");
				if (cue) expect(getComputedStyle(emptySide).backgroundImage).toBe("none");
				else expect(getComputedStyle(emptySide).backgroundImage).toContain("repeating-linear-gradient");
				expect(container.querySelector(".kb-diff-split-cell-placeholder")).not.toBeNull();
				expect(container.querySelector(side === 0 ? ".kb-diff-row-added" : ".kb-diff-row-removed")).not.toBeNull();
			} finally {
				style.remove();
			}
		},
	);

	it("keeps detached split reviews read-only even under a task agent context", async () => {
		const sendInput = await renderSplitReview(
			{
				path: "new.ts",
				status: "added",
				additions: 1,
				deletions: 0,
				oldText: null,
				newText: "new\n",
			},
			"focused",
		);
		const layout = container.querySelector<HTMLSelectElement>('select[aria-label="Diff layout"]')!;
		await act(async () => {
			layout.value = "split";
			layout.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(container.querySelector("[data-focused-review] .kb-diff-split-grid-shell")).not.toBeNull();
		expect(container.textContent).toContain("New file");
		expect(container.querySelector(askSelector)).toBeNull();
		expect(container.textContent).not.toContain("Send to agent");
		expect(sendInput).not.toHaveBeenCalled();
	});

	it.each(["unified", "split"] as const)(
		"captures exact displayed %s hunk and comparison source without sending",
		async (mode) => {
			const Diff = mode === "unified" ? UnifiedDiff : SplitDiff;
			const sendInput = vi.fn(async () => ({ ok: true }));
			const content = (
				<Diff
					path="example.ts"
					oldText={"const before = 1;\n"}
					newText={"const after = 2;\n"}
					comments={new Map()}
					onAddComment={() => {}}
					onUpdateComment={() => {}}
					onDeleteComment={() => {}}
					agentContextSource="Compare: base → feature"
				/>
			);
			await act(async () => root.render(content));
			expect(container.textContent).not.toContain("Ask agent");
			await act(async () =>
				root.render(
					<TaskAgentContextProvider
						projectId="project"
						taskId="task"
						taskCreatedAt={1}
						taskTitle="Task"
						source="Task worktree"
						summary={createTestTaskSessionSummary({
							taskId: "task",
							agentId: "codex",
							state: "awaiting_review",
							reviewReason: "hook",
							pid: 42,
							sessionInstanceId: "launch",
						})}
						sendInput={sendInput}
					>
						{content}
					</TaskAgentContextProvider>,
				),
			);
			const button = Array.from(container.querySelectorAll("button")).find((item) =>
				item.textContent?.includes("Ask agent"),
			);
			expect(button).toBeDefined();
			const strip = button?.closest(".kb-diff-hunk-action");
			const moduleUrl = import.meta.url;
			const style = document.createElement("style");
			style.textContent = readFileSync(new URL("../../../styles/diff.css", moduleUrl), "utf8");
			document.head.append(style);
			try {
				expect(strip).not.toBeNull();
				expect(getComputedStyle(strip!).backgroundColor).toBe(
					mode === "split" ? "var(--color-editor)" : "rgba(0, 0, 0, 0)",
				);
			} finally {
				style.remove();
			}
			await act(async () => button?.click());
			expect(document.querySelector("pre")?.textContent).toContain("Source: Compare: base → feature");
			expect(document.querySelector("pre")?.textContent).toContain("-const before = 1;\n+const after = 2;");
			expect(sendInput).not.toHaveBeenCalled();
		},
	);
});
