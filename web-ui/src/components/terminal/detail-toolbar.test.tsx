import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installTestClassicStyle } from "@/test-utils/classic-style";
import { CARD_LIST_DISPLAY_STORAGE_KEY, setCardListDisplay } from "@/theme/card-list-display";
import { DetailToolbar } from "./detail-toolbar";

vi.mock("@/components/ui/tooltip", () => ({ Tooltip: ({ children }: { children: React.ReactNode }) => children }));

describe("DetailToolbar", () => {
	let root: Root;
	let container: HTMLDivElement;
	const props: ComponentProps<typeof DetailToolbar> = {
		activeMainView: "board",
		activeSidebar: "all_tasks",
		onMainViewChange: vi.fn(),
		onSidebarChange: vi.fn(),
		hasSelectedTask: false,
		allTasksAttentionCount: 0,
		allTasksUnreadReviewCount: 0,
		allTasksHasUrgent: false,
	};
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		window.localStorage.removeItem(CARD_LIST_DISPLAY_STORAGE_KEY);
		container = document.createElement("div");
		root = createRoot(container);
	});
	afterEach(() => {
		act(() => root.unmount());
		vi.unstubAllGlobals();
		vi.clearAllMocks();
	});
	function render(overrides?: Partial<typeof props>): HTMLButtonElement[] {
		act(() => root.render(<DetailToolbar {...props} {...overrides} />));
		return Array.from(container.querySelectorAll("button"));
	}
	it("puts side panels above the divider and main views below it", () => {
		const buttons = render({ hasSelectedTask: true });
		expect(container.querySelector("nav")?.dataset.labels).toBe("true");
		expect(container.querySelector('[role="group"][aria-label="Panels"]')?.querySelectorAll("button")).toHaveLength(
			4,
		);
		expect(container.querySelector('[role="group"][aria-label="Views"]')?.querySelectorAll("button")).toHaveLength(4);
		expect(container.textContent).not.toMatch(/Panels|Views/u);
		for (const button of buttons) {
			expect(button.classList.contains("h-11")).toBe(true);
			expect(button.textContent).toBe(button.getAttribute("aria-label"));
			expect(button.querySelector("span")?.classList.contains("whitespace-nowrap")).toBe(true);
			expect(button.querySelector("svg")?.getAttribute("width")).toBe("18");
		}
		expect(
			[...container.querySelectorAll("button,hr")].map((node) => node.getAttribute("aria-label") ?? node.tagName),
		).toEqual(["Activity", "Projects", "Tasks", "Commit", "HR", "Board", "Terminal", "Files", "Git"]);
		const [allTasks, , tasks, , board] = buttons;
		expect(allTasks?.getAttribute("aria-pressed")).toBe("true");
		expect(board?.getAttribute("aria-pressed")).toBe("true");
		for (const button of [allTasks, board]) {
			expect(button?.classList.contains("bg-selection")).toBe(false);
			expect(button?.classList.contains("before:bg-accent")).toBe(true);
			expect(button?.classList.contains("before:inset-y-[3px]")).toBe(true);
			expect(button?.classList.contains("text-accent")).toBe(true);
		}
		expect(tasks?.classList.contains("before:bg-accent")).toBe(false);
		act(() => {
			allTasks?.click();
			board?.click();
			tasks?.click();
		});
		expect(props.onMainViewChange).toHaveBeenCalledExactlyOnceWith("board");
		expect(props.onSidebarChange).toHaveBeenNthCalledWith(1, "all_tasks");
		expect(props.onSidebarChange).toHaveBeenNthCalledWith(2, "task_column");
	});
	it("hides captions while retaining named groups, active selections and badges", () => {
		const [allTasks, , , , board] = render({ allTasksAttentionCount: 1, allTasksHasUrgent: true });
		act(() => {
			setCardListDisplay("showNavigationLabels", false);
		});
		expect(container.querySelector("nav")?.dataset.labels).toBe("false");
		expect(container.textContent).not.toMatch(/Panels|Views/u);
		expect(
			[...container.querySelectorAll('[role="group"]')].map((group) => group.getAttribute("aria-label")),
		).toEqual(["Panels", "Views"]);
		for (const button of [allTasks, board]) {
			expect(button?.textContent).toBe("");
			expect(button?.getAttribute("aria-pressed")).toBe("true");
			expect(button?.classList.contains("before:inset-y-1.5")).toBe(true);
		}
		expect(allTasks?.getAttribute("aria-label")).toBe("Activity");
		expect(allTasks?.querySelector(".bg-status-orange")).not.toBeNull();
		act(() => {
			setCardListDisplay("showNavigationLabels", true);
		});
		expect(board?.textContent).toBe("Board");
	});

	it("keeps Classic icon-only without losing the modern preference", ({ onTestFinished }) => {
		const style = installTestClassicStyle();
		onTestFinished(style.dispose);
		const [allTasks] = render();
		expect(container.textContent).toBe("");
		expect(allTasks?.classList.contains("size-8")).toBe(true);
		act(() => style.set(false));
		expect(allTasks?.textContent).toBe("Activity");
	});

	it("hides only the unread part of the badge when new-result notifications are off", () => {
		const [row] = render({ allTasksAttentionCount: 3, allTasksUnreadReviewCount: 2, allTasksHasUrgent: true });
		act(() => {
			setCardListDisplay("showNewResultNotifications", false);
		});
		expect(row?.querySelector(".bg-status-orange")).not.toBeNull();
		expect(container.textContent).toContain("1 needing attention");
		const [unreadOnly] = render({ allTasksAttentionCount: 2, allTasksUnreadReviewCount: 2 });
		expect(unreadOnly?.getAttribute("aria-describedby")).toBeNull();
	});
	it.each([
		[0, false, null],
		[3, true, "orange"],
		[3, false, "blue"],
	] as const)(
		"shows the Activity badge for %d attention items (urgent: %s)",
		(allTasksAttentionCount, allTasksHasUrgent, color) => {
			const [allTasks] = render({ allTasksAttentionCount, allTasksHasUrgent, projectUnavailable: true });
			expect(allTasks?.disabled).toBe(false);
			expect(allTasks?.querySelector("span")?.className.match(/bg-status-(\w+)/u)?.[1] ?? null).toBe(color);
			expect(allTasks?.getAttribute("aria-label")).toBe("Activity");
			const description = allTasks?.getAttribute("aria-describedby");
			expect(description !== null).toBe(allTasksAttentionCount > 0);
			if (description) {
				const text = [...container.querySelectorAll("[id]")].find(
					(element) => element.id === description,
				)?.textContent;
				expect(text).toContain("3 needing attention");
				expect(text?.includes("input requests or failures")).toBe(allTasksHasUrgent);
			}
		},
	);
});
