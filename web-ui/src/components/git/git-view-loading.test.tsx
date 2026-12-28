import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { DiffViewerPanelProps } from "@/components/git/panels/diff-viewer-panel";
import { TooltipProvider } from "@/components/ui/tooltip";
import { GitView } from "./git-view";

const imports = vi.hoisted(() => ({ diff: vi.fn(), conflicts: vi.fn() }));
let release!: () => void;
const pending = new Promise<void>((resolve) => {
	release = resolve;
});
vi.mock("./panels/diff-viewer-panel", async () => {
	imports.diff();
	await pending;
	return {
		DiffViewerPanel: ({ selectedPath, viewMode }: DiffViewerPanelProps) => <p>{`${selectedPath}: ${viewMode}`}</p>,
	};
});
vi.mock("./panels/conflict-resolution-panel", () => {
	imports.conflicts();
	return { ConflictResolutionPanel: () => <p>Resolve conflicts</p> };
});

const file = { path: "app.ts", status: "modified", additions: 1, deletions: 0, oldText: null, newText: null };
let state: "pending" | "unavailable" | "clean" | "changed" | "conflict" = "pending";
vi.mock("@/hooks/git/use-git-view", () => ({
	useGitView: () => ({
		activeTab: "uncommitted",
		fileTreeVisible: true,
		selectedPath: file.path,
		compare: {},
		conflictResolution: { isActive: state === "conflict", conflictState: state === "conflict" ? {} : null },
		diffComments: new Map(),
		isRuntimeAvailable: state !== "unavailable",
		isChangesPending: state === "pending",
		hasNoChanges: state === "clean",
		activeFiles: state === "pending" || state === "unavailable" ? null : state === "clean" ? [] : [file],
		enrichedFiles: [file],
	}),
}));

it("keeps a clean Git view light and loads only the panel the review needs", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	const render = () =>
		act(async () =>
			root.render(
				<TooltipProvider>
					<GitView currentProjectId="project" selectedCard={null} />
				</TooltipProvider>,
			),
		);
	try {
		await render();
		state = "unavailable";
		await render();
		expect(container.textContent).toContain("Git review unavailable.");
		state = "clean";
		await render();
		expect(container.textContent).toContain("No uncommitted changes");
		expect(imports.diff).not.toHaveBeenCalled();
		expect(imports.conflicts).not.toHaveBeenCalled();

		state = "changed";
		await render();
		await vi.waitFor(() => expect(imports.diff).toHaveBeenCalledOnce());
		expect(imports.conflicts).not.toHaveBeenCalled();
		expect(container.querySelector('[role="status"]')?.textContent).toContain("Loading Git diff");
		expect(container.textContent).toContain(file.path);
		const layout = container.querySelector<HTMLSelectElement>('[aria-label="Diff layout"]')!;
		await act(async () => {
			layout.value = "resulting";
			layout.dispatchEvent(new Event("change", { bubbles: true }));
			release();
			await vi.dynamicImportSettled();
		});
		expect(container.textContent).toContain("app.ts: resulting");

		state = "conflict";
		await render();
		await act(async () => vi.dynamicImportSettled());
		expect(imports.conflicts).toHaveBeenCalledOnce();
		expect(container.textContent).toBe("Resolve conflicts");
	} finally {
		release();
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	}
});
