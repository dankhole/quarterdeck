import { resolveTaskCardColor } from "@runtime-contract";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectRow } from "@/components/app/project-navigation-row";
import type { RuntimeProjectSummary } from "@/runtime/types";
import { installTestClassicStyle } from "@/test-utils/classic-style";
import { setCardListDisplay } from "@/theme/card-list-display";

const project: RuntimeProjectSummary = {
	id: "stable-project-id",
	name: "Long example project name",
	path: "/tmp/example",
	boardRevision: 0,
	taskCounts: { in_progress: 3, review: 4, trash: 0 },
};

describe("ProjectRow face and action reveal", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		localStorage.clear();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	function renderRow(overrides: Partial<ComponentProps<typeof ProjectRow>> = {}) {
		act(() => {
			root.render(
				<ProjectRow
					project={project}
					isCurrent={false}
					removingProjectId={null}
					needsInputCount={1}
					errorCount={1}
					onSelect={() => {}}
					onRemove={() => {}}
					{...overrides}
				/>,
			);
		});
		return container.querySelector<HTMLElement>(".kb-project-row")!;
	}

	it("preloads only on mouse dwell and cancels a pending hint when admission is withdrawn", ({ onTestFinished }) => {
		vi.useFakeTimers();
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const onPreload = vi.fn();
		const row = renderRow({ onPreload });
		act(() => {
			row.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
			vi.advanceTimersByTime(30);
		});
		renderRow();
		vi.advanceTimersByTime(200);
		expect(onPreload).not.toHaveBeenCalled();
		renderRow({ onPreload });
		act(() => {
			row.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
			row.querySelector<HTMLButtonElement>("[data-project-id]")!.focus();
			vi.advanceTimersByTime(200);
		});
		expect(onPreload).not.toHaveBeenCalled();
		act(() => {
			row.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
			vi.advanceTimersByTime(200);
		});
		expect(onPreload).toHaveBeenCalledExactlyOnceWith(project.id);
	});

	it("uses project ID for a persistent tinted face regardless of task-card tint settings", () => {
		const row = renderRow();
		expect(row.classList.contains("kb-project-row-cast")).toBe(true);
		expect(row.style.getPropertyValue("--project-row-color")).toBe(resolveTaskCardColor(project.id));
		act(() => {
			setCardListDisplay("tintCardsByTask", false);
			setCardListDisplay("tintSidebarCards", false);
		});
		expect(row.style.getPropertyValue("--project-row-color")).toBe(resolveTaskCardColor(project.id));
		renderRow({ project: { ...project, name: "Renamed", path: "/tmp/renamed" }, isCurrent: true });
		expect(row.style.getPropertyValue("--project-row-color")).toBe(resolveTaskCardColor(project.id));
		expect(row.classList.contains("kb-project-row-selected")).toBe(true);
		expect(row.querySelector("[aria-current='page']")).not.toBeNull();
	});

	it("keeps all four badges and both existing action targets when focused, dragging, or opening the menu", () => {
		const onSelect = vi.fn();
		const row = renderRow({ onSelect });
		const select = row.querySelector<HTMLButtonElement>("[data-project-id]")!;
		const badges = select.querySelector<HTMLElement>("[role='group']")!;
		const grip = row.querySelector<HTMLButtonElement>(".kb-project-row-grip")!;
		const menu = row.querySelector<HTMLButtonElement>("[aria-label='Actions for Long example project name']")!;
		expect(badges.children).toHaveLength(4);
		expect(badges.parentElement).toBe(select);
		act(() => grip.focus());
		expect(document.activeElement).toBe(grip);
		act(() => {
			menu.focus();
			menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(menu.getAttribute("aria-expanded")).toBe("true");
		expect(row.classList.contains("kb-project-row-menu-open")).toBe(true);
		expect(badges.children).toHaveLength(4);
		expect(badges.parentElement).toBe(select);
		expect(onSelect).not.toHaveBeenCalled();
		renderRow({ isDragging: true, onSelect });
		expect(row.classList.contains("kb-project-row-dragging")).toBe(true);
		expect(row.querySelector(".kb-project-row-grip")).toBe(grip);
	});

	it("does not add a project face or modify Classic spacing and badges", ({ onTestFinished }) => {
		const style = installTestClassicStyle();
		onTestFinished(style.dispose);
		const row = renderRow({ isCurrent: true });
		expect(row.classList.contains("kb-project-row-cast")).toBe(false);
		expect(row.style.getPropertyValue("--project-row-color")).toBe("");
		expect(row.querySelector(".kb-classic-project-activity")).not.toBeNull();
		expect(row.classList.contains("kb-project-row-selected")).toBe(true);
	});
});
