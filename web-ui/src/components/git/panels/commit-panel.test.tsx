import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";
import type { UseCommitPanelResult } from "@/hooks/git/use-commit-panel";
import type { FileNavigation } from "@/hooks/git/use-git-navigation";
import type { RuntimeWorkdirFileChange } from "@/runtime/types";

const useCommitPanelMock = vi.hoisted(() => vi.fn<() => UseCommitPanelResult>());

vi.mock("@/hooks/git/use-commit-panel", () => ({
	useCommitPanel: useCommitPanelMock,
}));

vi.mock("@/stores/project-metadata-store", () => ({
	useHomeStashCount: () => 0,
}));

vi.mock("@/resize/layout-customizations", () => ({
	useLayoutResetEffect: () => {},
}));

vi.mock("@/hooks/git/use-stash-list", () => ({
	useStashList: () => ({
		isExpanded: true,
		entries: [{ index: 0, message: "Pending docs", branch: "main", date: Date.now() }],
	}),
}));

import { CommitPanel } from "@/components/git/panels/commit-panel";

const files: RuntimeWorkdirFileChange[] = [
	{ path: "src/a.ts", status: "modified", additions: 2, deletions: 1, oldText: null, newText: null },
];

function createCommitPanelResult(overrides: Partial<UseCommitPanelResult> = {}): UseCommitPanelResult {
	return {
		files,
		selectableFileCount: 1,
		selectedPaths: ["src/a.ts"],
		isAllSelected: true,
		isIndeterminate: false,
		toggleFile: vi.fn(),
		toggleAll: vi.fn(),
		message: "",
		setMessage: vi.fn(),
		canCommit: false,
		commitBlockedReason: null,
		canPush: false,
		isLoading: false,
		isCommitting: false,
		isPushing: false,
		isDiscarding: false,
		isRollingBack: false,
		isStashing: false,
		isGeneratingMessage: false,
		generateMessage: vi.fn(async () => {}),
		stashMessage: "",
		setStashMessage: vi.fn(),
		stashChanges: vi.fn(async () => {}),
		lastError: null,
		clearError: vi.fn(),
		commitFiles: vi.fn(async () => {}),
		commitAndPush: vi.fn(async () => {}),
		discardAll: vi.fn(async () => {}),
		rollbackFile: vi.fn(async () => {}),
		...overrides,
	};
}

function createRect(height: number): DOMRect {
	return {
		x: 0,
		y: 0,
		width: 320,
		height,
		top: 0,
		right: 320,
		bottom: height,
		left: 0,
		toJSON: () => ({}),
	};
}

function requireElement(container: HTMLElement, selector: string): HTMLElement {
	const element = container.querySelector(selector);
	if (!(element instanceof HTMLElement)) {
		throw new Error(`Expected element for selector ${selector}.`);
	}
	return element;
}

describe("CommitPanel", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		window.localStorage.clear();
		useCommitPanelMock.mockReturnValue(createCommitPanelResult());
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		vi.restoreAllMocks();
		window.localStorage.clear();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	function render(navigateToFile?: (nav: FileNavigation) => void): void {
		act(() => {
			root.render(
				<TooltipProvider>
					<CommitPanel projectId="project-1" taskId={null} baseRef="main" navigateToFile={navigateToFile} />
				</TooltipProvider>,
			);
		});
	}

	it("opens the working diff from the filename without toggling the file checkbox", () => {
		const path = "docs/replay-runbook.md";
		const toggleFile = vi.fn();
		const navigateToFile = vi.fn();
		useCommitPanelMock.mockReturnValue(
			createCommitPanelResult({
				files: [{ ...files[0]!, path, deletions: 2 }],
				selectedPaths: [path],
				toggleFile,
			}),
		);
		render(navigateToFile);

		const filename = requireElement(container, `button[aria-label="Review changes to ${path}"]`);
		const checkbox = requireElement(container, `[role="checkbox"][aria-label="${path}"]`);
		expect(filename.classList.contains("min-h-6")).toBe(true);
		expect(checkbox.classList.contains("size-6")).toBe(true);
		expect(filename.nextElementSibling?.textContent).toBe("+2−2");
		act(() => filename.click());
		expect(navigateToFile).toHaveBeenCalledWith({ targetView: "git", filePath: path });
		expect(toggleFile).not.toHaveBeenCalled();

		act(() => checkbox.click());
		expect(toggleFile).toHaveBeenCalledExactlyOnceWith(path);
		expect(navigateToFile).toHaveBeenCalledOnce();
	});

	it("explains nested repositories, disables their checkboxes, and counts only selectable files", () => {
		useCommitPanelMock.mockReturnValue(
			createCommitPanelResult({
				files: [...files, { ...files[0]!, path: ".gitops-dev-docs/", status: "untracked" }],
			}),
		);
		render();
		const checkbox = requireElement(container, '[aria-label="Exclude nested repository .gitops-dev-docs/"]');
		expect(checkbox.hasAttribute("disabled")).toBe(true);
		expect(checkbox.getAttribute("data-state")).toBe("unchecked");
		expect(container.textContent).toContain(
			"Nested repository. Manage its changes separately; excluded from selection.",
		);
		expect(container.textContent).toContain("Select all (1 file)");
	});

	it("disables select all when only nested repositories are listed", () => {
		useCommitPanelMock.mockReturnValue(
			createCommitPanelResult({
				files: [{ ...files[0]!, path: "nested/", status: "untracked" }],
				selectableFileCount: 0,
				selectedPaths: [],
				isAllSelected: false,
			}),
		);
		render();
		expect(requireElement(container, '[aria-label="Select all files"]').hasAttribute("disabled")).toBe(true);
	});

	it("moves focus into the labeled stash message and clears only that draft on removal", () => {
		const result = createCommitPanelResult({ message: "Limit checkout retries", stashMessage: "Retry handling" });
		useCommitPanelMock.mockReturnValue(result);
		render();
		const add = requireElement(container, 'button[aria-label="Add stash message"]');
		act(() => {
			add.focus();
			add.click();
		});
		const stash = container.querySelector<HTMLInputElement>('input[name="stash-message"]');
		expect(document.activeElement).toBe(stash);
		expect(stash?.getAttribute("aria-label")).toBe("Stash message (optional)");
		expect(stash?.placeholder).toBe("Stash message (optional)");
		expect(stash?.value).toBe(result.stashMessage);
		const message = container.querySelector<HTMLTextAreaElement>('textarea[name="commit-message"]');
		expect(message?.getAttribute("aria-label")).toBe("Commit message");
		expect(stash?.closest(".overflow-y-auto")).toBe(message?.closest(".overflow-y-auto"));
		const remove = requireElement(container, 'button[aria-label="Remove stash message"]');
		act(() => {
			remove.focus();
			remove.click();
		});
		expect(document.activeElement).toBe(requireElement(container, 'button[aria-label="Add stash message"]'));
		expect(result.setStashMessage).toHaveBeenCalledExactlyOnceWith("");
		expect(result.setMessage).not.toHaveBeenCalled();
		expect(message?.value).toBe(result.message);
	});

	it("keeps stash and discard above the message, and generates from a labeled corner control", async () => {
		const generateMessage = vi.fn(async () => {});
		const discardAll = vi.fn(async () => {});
		useCommitPanelMock.mockReturnValue(
			createCommitPanelResult({ generateMessage, discardAll, canCommit: true, canPush: true }),
		);
		render();
		const message = requireElement(container, 'textarea[name="commit-message"]');
		const generate = requireElement(container, 'button[aria-label="Generate commit message from diff"]');
		const discard = requireElement(container, 'button[aria-label="Discard all"]');
		const stash = requireElement(container, 'button[aria-label="Stash"]');
		expect(message.getAttribute("placeholder")).toBe("Commit message");
		expect(message.getAttribute("rows")).toBe("3");
		expect(message.parentElement).toBe(generate.parentElement);
		expect(generate.parentElement?.previousElementSibling?.contains(stash)).toBe(true);
		expect(generate.parentElement?.previousElementSibling?.contains(discard)).toBe(true);
		expect(discard.classList.contains("kb-git-removal-text")).toBe(true);
		expect(discard.classList.contains("bg-transparent")).toBe(true);
		const commit = requireElement(container, 'button[aria-label="Commit"]');
		const commitAndPush = requireElement(container, 'button[aria-label="Commit & Push"]');
		expect(commit.parentElement?.classList.contains("flex-wrap")).toBe(true);
		expect(commit.classList.contains("bg-action-primary")).toBe(true);
		expect(commitAndPush.classList.contains("bg-action-primary")).toBe(false);
		await act(async () => generate.click());
		expect(generateMessage).toHaveBeenCalledOnce();
		await act(async () => discard.click());
		expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Discard all changes?");
		expect(discardAll).not.toHaveBeenCalled();
		const confirmation = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(
			(button) => button.textContent === "Discard All",
		);
		expect(confirmation).toBeInstanceOf(HTMLButtonElement);
		await act(async () => confirmation?.click());
		expect(discardAll).toHaveBeenCalledOnce();
	});

	it("keeps compact commit buttons outside the scrolling form and lets names take priority over counts", () => {
		useCommitPanelMock.mockReturnValue(
			createCommitPanelResult({
				files: [{ ...files[0]!, path: "src/example.ts" }],
				selectedPaths: ["src/example.ts"],
				canCommit: true,
				canPush: true,
			}),
		);
		render();
		const panel = requireElement(container, '[class~="@container/commit-panel"]');
		const filename = requireElement(panel, '[title="src/example.ts"]');
		expect(filename.textContent).toContain("example.ts");
		expect(filename.nextElementSibling?.classList.contains("@max-[160px]/commit-panel:col-start-3")).toBe(true);
		const selectAll = requireElement(panel, '[aria-label="Select all files"]');
		expect(selectAll.nextElementSibling?.textContent).toContain("Select all");
		const message = requireElement(panel, 'textarea[name="commit-message"]');
		const commit = requireElement(panel, 'button[aria-label="Commit"]');
		const push = requireElement(panel, 'button[aria-label="Commit & Push"]');
		const form = message.closest(".overflow-y-auto");
		expect(form).not.toBeNull();
		expect(form?.nextElementSibling).toBe(commit.parentElement);
		expect(commit.parentElement?.classList.contains("flex-wrap")).toBe(true);
		expect(commit.parentElement?.contains(push)).toBe(true);
		for (const button of [commit, push]) {
			expect(button.classList.contains("h-7")).toBe(true);
			expect(button.classList.contains("w-full")).toBe(false);
			expect(button.classList.contains("flex-auto")).toBe(false);
		}
	});

	it("lets the folder label shrink or disappear before truncating the filename and keeps the full path accessible", () => {
		const path = "src/runtime/replay-pagination.ts";
		useCommitPanelMock.mockReturnValue(createCommitPanelResult({ files: [{ ...files[0]!, path }] }));
		render();
		const label = requireElement(container, `[title="${path}"]`);
		expect(label.classList.contains("@container/commit-file-name")).toBe(true);
		const [filename, folder] = Array.from(label.children);
		expect(filename?.classList).toContain("shrink-0");
		expect(filename?.classList).toContain("max-w-full");
		expect(Array.from(folder?.classList ?? [])).toEqual(
			expect.arrayContaining([
				"shrink",
				"min-w-0",
				"@container/commit-file-folder",
				"@max-[7rem]/commit-file-name:hidden",
			]),
		);
		expect(folder?.firstElementChild?.classList.contains("@max-[2.5rem]/commit-file-folder:hidden")).toBe(true);
		expect(folder?.firstElementChild?.classList.contains("truncate")).toBe(true);
		expect(folder?.textContent?.trim()).toBe("src/runtime");
		expect(folder?.getAttribute("aria-hidden")).toBe("true");
		expect(label.parentElement?.querySelector('[role="checkbox"]')?.getAttribute("aria-label")).toBe(path);
		const name = requireElement(label, ".inline-flex");
		expect(name.querySelector(".sr-only")?.textContent).toBe("replay-pagination.ts");
		expect(name.querySelector(".truncate[aria-hidden=true]")?.textContent).toBe("replay-pagin");
		expect(name.querySelector(".shrink-0[aria-hidden=true]")?.textContent).toBe("ation.ts");
	});

	it("uses a top divider resize handle instead of native textarea resizing", () => {
		render();

		const separator = requireElement(container, '[aria-label="Resize commit controls"]');
		const textarea = requireElement(container, 'textarea[name="commit-message"]');
		const grip = Array.from(separator.children).find(
			(child): child is HTMLElement => child instanceof HTMLElement && child.className.includes("items-center"),
		);
		if (!(grip instanceof HTMLElement)) {
			throw new Error("Expected a visible resize grip.");
		}

		expect(separator.getAttribute("aria-orientation")).toBe("horizontal");
		expect(grip.className).toContain("left-1/2");
		expect(grip.className).toContain("-translate-x-1/2");
		expect(textarea.className).toContain("resize-none");
		expect(textarea.className).not.toContain("resize-y");
	});

	it("reserves changes and expanded stash space while allowing the preferred controls height to shrink", () => {
		render();
		const divider = requireElement(container, '[aria-label="Resize commit controls"]');
		expect(divider.parentElement?.classList.contains("overflow-y-auto")).toBe(true);
		expect(divider.previousElementSibling).toHaveProperty("style.minHeight", "112px");
		expect(divider.nextElementSibling?.classList.contains("shrink-0")).toBe(false);
		expect(divider.nextElementSibling?.nextElementSibling?.className).toContain("data-[state=open]:min-h-20");
	});

	it("opens the existing context menu from native stash button activation", async () => {
		render();
		const row = requireElement(container, 'button[aria-label="Actions for stash #0: Pending docs"]');
		expect(row.getAttribute("aria-haspopup")).toBe("menu");
		await act(async () => {
			row.focus();
			row.click();
		});
		expect(document.querySelector('[role="menu"]')?.textContent).toContain("Apply");
	});

	it("resizes the commit controls by dragging the divider line", () => {
		render();

		const separator = requireElement(container, '[aria-label="Resize commit controls"]');
		const changesList = separator.previousElementSibling;
		const commitControls = separator.nextElementSibling;
		if (!(changesList instanceof HTMLElement) || !(commitControls instanceof HTMLElement)) {
			throw new Error("Expected the resize separator between the changes list and commit controls.");
		}

		vi.spyOn(changesList, "getBoundingClientRect").mockReturnValue(createRect(300));
		vi.spyOn(commitControls, "getBoundingClientRect").mockReturnValue(createRect(196));

		act(() => {
			separator.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientY: 220 }));
		});
		act(() => {
			window.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientY: 120 }));
		});

		expect(commitControls.style.height).toBe("296px");

		act(() => {
			window.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientY: 120 }));
		});
	});
	it("explains how to finish an active merge instead of offering a selected-file commit", () => {
		useCommitPanelMock.mockReturnValue(
			createCommitPanelResult({
				commitBlockedReason: "A merge is in progress. Use Complete Merge in the Git view to finish it.",
			}),
		);
		render();
		expect(container.querySelector('[role="status"]')?.textContent).toContain("Use Complete Merge");
		const commitButtons = Array.from(container.querySelectorAll("button")).filter((button) =>
			/^(Commit|Commit & Push)$/.test(button.textContent ?? ""),
		);
		expect(commitButtons).toHaveLength(2);
		expect(commitButtons.every((button) => button.disabled)).toBe(true);
	});
});
