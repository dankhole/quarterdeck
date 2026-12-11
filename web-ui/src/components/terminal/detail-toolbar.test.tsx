import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DetailToolbar } from "./detail-toolbar";

vi.mock("@/components/ui/tooltip", () => ({ Tooltip: ({ children }: { children: React.ReactNode }) => children }));

describe("DetailToolbar", () => {
	let root: Root;
	let container: HTMLDivElement;
	const props: ComponentProps<typeof DetailToolbar> = {
		activeMainView: "inbox",
		activeSidebar: "projects",
		onMainViewChange: vi.fn(),
		onSidebarChange: vi.fn(),
		hasSelectedTask: false,
		inboxAttentionCount: 0,
		inboxHasUrgent: false,
	};
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
	it("puts Inbox and Board above the divider, Projects and Tasks below it", () => {
		const buttons = render({ hasSelectedTask: true });
		expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
			"Inbox",
			"Board",
			"Terminal",
			"Files",
			"Git",
			"Projects",
			"Tasks",
			"Commit",
		]);
		expect(buttons[0]?.getAttribute("aria-pressed")).toBe("true");
		expect(buttons[1]?.querySelector("svg")?.outerHTML).not.toBe(buttons[6]?.querySelector("svg")?.outerHTML);
		act(() => {
			buttons[0]?.click();
			buttons[1]?.click();
			buttons[6]?.click();
		});
		expect(props.onMainViewChange).toHaveBeenNthCalledWith(1, "inbox");
		expect(props.onMainViewChange).toHaveBeenNthCalledWith(2, "board");
		expect(props.onSidebarChange).toHaveBeenCalledExactlyOnceWith("task_column");
	});
	it.each([
		[0, false, null],
		[3, true, "orange"],
		[3, false, "blue"],
	] as const)(
		"shows the Inbox badge for %d attention items (urgent: %s)",
		(inboxAttentionCount, inboxHasUrgent, color) => {
			const [inbox] = render({ inboxAttentionCount, inboxHasUrgent, projectUnavailable: true });
			expect(inbox?.disabled).toBe(false);
			expect(inbox?.querySelector("span")?.className.match(/bg-status-(\w+)/u)?.[1] ?? null).toBe(color);
			expect(inbox?.getAttribute("aria-label")).toBe(inboxAttentionCount ? "Inbox (3 needing attention)" : "Inbox");
		},
	);
});
