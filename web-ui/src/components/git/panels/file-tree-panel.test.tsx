import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeWorkdirFileChange } from "@/runtime/types";
import { CARD_LIST_DISPLAY_STORAGE_KEY, setCardListDisplay } from "@/theme/card-list-display";
import { FileTreePanel } from "./file-tree-panel";

const files: RuntimeWorkdirFileChange[] = ["src/nested/app.ts", "src/other.ts", "README.md"].map((path) => ({
	path,
	status: "modified",
	additions: 2,
	deletions: 1,
	oldText: null,
	newText: null,
}));

describe("FileTreePanel folder expansion", () => {
	let container: HTMLDivElement;
	let root: Root;
	const onSelectPath = vi.fn();

	beforeEach(() => {
		onSelectPath.mockReset();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
	});

	async function render(projectFiles = files) {
		await act(async () => {
			root.render(
				<FileTreePanel projectFiles={projectFiles} selectedPath="src/nested/app.ts" onSelectPath={onSelectPath} />,
			);
		});
	}

	function button(name: string) {
		const result = Array.from(container.querySelectorAll("button")).find(
			(element) => element.querySelector(".truncate")?.textContent === name,
		);
		if (!result) throw new Error(`Missing button: ${name}`);
		return result;
	}

	async function click(name: string) {
		await act(async () => button(name).click());
	}

	it("starts expanded and toggles folder contents without selecting a file", async () => {
		await render();
		expect(button("src").getAttribute("aria-expanded")).toBe("true");
		expect(button("app.ts").classList.contains("kb-file-tree-row-selected")).toBe(true);
		await click("src");
		expect(button("src").getAttribute("aria-expanded")).toBe("false");
		expect(container.textContent).not.toContain("app.ts");
		expect(container.textContent).not.toContain("other.ts");
		expect(button("README.md")).toBeDefined();
		expect(onSelectPath).not.toHaveBeenCalled();
		await click("src");
		expect(button("src").getAttribute("aria-expanded")).toBe("true");
		expect(button("app.ts").classList.contains("kb-file-tree-row-selected")).toBe(true);
		await click("app.ts");
		expect(onSelectPath).toHaveBeenCalledWith("src/nested/app.ts");
		expect(button("app.ts").hasAttribute("aria-expanded")).toBe(false);
	});

	it("uses the straight selection bar beside nested content without shifting indentation", async () => {
		await render();
		const selected = button("app.ts");
		const unselected = button("other.ts");
		expect(selected.classList.contains("kb-selection-marker")).toBe(true);
		expect(selected.classList.contains("h-[26px]")).toBe(true);
		expect(selected.classList.contains("text-[12.5px]")).toBe(true);
		expect(selected.classList.contains("gap-x-1.5")).toBe(true);
		expect(selected.querySelector(".text-readable-status-orange")?.classList.contains("font-semibold")).toBe(true);
		expect(unselected.classList.contains("kb-selection-marker")).toBe(false);
		expect(selected.style.getPropertyValue("--nav-row-indent")).toBe("28px");
		const moduleUrl = import.meta.url;
		const rules = readFileSync(new URL("../../../styles/components.css", moduleUrl), "utf8");
		expect(rules.match(/\.kb-selection-marker \{[^}]+\}/u)?.[0]).toContain("var(--color-accent) 8%, transparent");
		expect(rules.match(/\.kb-selection-marker \{[^}]+\}/u)?.[0]).not.toContain("box-shadow");
		const bar = rules.match(/\.kb-selection-marker::before \{[^}]+\}/u)?.[0];
		expect(bar).toContain("inset-block: 4px");
		expect(bar).toContain("inline-size: 2px");
		expect(bar).toContain("inset-inline-start: var(--nav-selection-inset, 2px)");
		expect(rules.match(/\.kb-file-tree-row-selected \{[^}]+\}/u)?.[0]).toContain("var(--nav-row-indent) + 22px");
	});

	it("keeps file and directory names sans regardless of the code font setting", async () => {
		try {
			await render();
			for (const value of [true, false]) {
				await act(async () => {
					setCardListDisplay("codeFontForNames", value);
				});
				expect(button("app.ts").querySelector(".truncate")?.classList.contains("font-mono")).toBe(false);
				expect(button("src").querySelector(".truncate")?.classList.contains("font-mono")).toBe(false);
			}
		} finally {
			window.localStorage.removeItem(CARD_LIST_DISPLAY_STORAGE_KEY);
		}
	});

	it("keeps orange M markers on both selected and unselected changed files", async () => {
		await render();
		for (const name of ["app.ts", "other.ts"]) {
			expect(button(name).querySelector(".text-readable-status-orange")?.textContent).toBe("M");
		}
	});

	it("uses restored folder state and reports expansion changes to its owner", async () => {
		const onChange = vi.fn();
		const renderControlled = async (directories: string[]) => {
			await act(async () =>
				root.render(
					<FileTreePanel
						projectFiles={files}
						selectedPath={null}
						onSelectPath={onSelectPath}
						collapsedDirectories={new Set(directories)}
						onCollapsedDirectoriesChange={onChange}
					/>,
				),
			);
		};
		await renderControlled(["src/nested"]);
		expect(button("src").getAttribute("aria-expanded")).toBe("true");
		expect(button("nested").getAttribute("aria-expanded")).toBe("false");
		await click("nested");
		expect(onChange).toHaveBeenLastCalledWith(new Set());
		await renderControlled([]);
		expect(button("nested").getAttribute("aria-expanded")).toBe("true");
		await click("src");
		expect(onChange).toHaveBeenLastCalledWith(new Set(["src"]));
		await act(async () => root.render(null));
		await renderControlled(["src"]);
		expect(button("src").getAttribute("aria-expanded")).toBe("false");
		expect(container.textContent).not.toContain("app.ts");
	});

	it("preserves nested collapse choices when a parent reopens and files refresh", async () => {
		await render();
		await click("nested");
		expect(button("nested").getAttribute("aria-expanded")).toBe("false");
		expect(button("other.ts")).toBeDefined();
		await click("src");
		await render([...files]);
		expect(button("src").getAttribute("aria-expanded")).toBe("false");
		await click("src");
		expect(button("nested").getAttribute("aria-expanded")).toBe("false");
		expect(container.textContent).not.toContain("app.ts");
		await click("nested");
		expect(button("app.ts")).toBeDefined();
	});
});
