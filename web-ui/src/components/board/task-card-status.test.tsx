import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TaskCardIndicators } from "@/components/board/task-card-status";
import { CARD_LIST_DISPLAY_STORAGE_KEY, setCardListDisplay } from "@/theme/card-list-display";

describe("TaskCardIndicators review eye", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		window.localStorage.removeItem(CARD_LIST_DISPLAY_STORAGE_KEY);
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		window.localStorage.removeItem(CARD_LIST_DISPLAY_STORAGE_KEY);
	});

	const render = (unreadReview: boolean, showIcon = true) =>
		act(() =>
			root.render(
				<TaskCardIndicators
					visual="review"
					label="Ready for review"
					showIcon={showIcon}
					tooltip={false}
					unreadReview={unreadReview}
				/>,
			),
		);
	const slot = () => container.querySelector('[data-task-card-indicator="status"]');

	it("hides the grey eye by default while preserving the status label and the green eye for unseen results", async () => {
		await render(false);
		expect(slot()?.classList.contains("sr-only")).toBe(true);
		expect(slot()?.querySelector("svg")).toBeNull();
		expect(slot()?.querySelector('[aria-label="Ready for review"]')).not.toBeNull();
		await render(true);
		expect(slot()?.querySelector(".text-status-green .lucide-eye")).not.toBeNull();
	});

	it("reserves no visible status slot above FileDiff when status icons are hidden", async () => {
		await act(async () => {
			setCardListDisplay("taskCardStyle", "dock");
			root.render(
				<TaskCardIndicators
					visual="running"
					label="Running"
					showIcon={false}
					dirtyIndicator={<span role="img" aria-label="Uncommitted changes" />}
				/>,
			);
		});
		const stack = container.querySelector("[data-task-card-status-stack]");
		expect(stack?.firstElementChild).toBe(slot());
		expect(slot()?.classList.contains("sr-only")).toBe(true);
		expect(slot()?.querySelector('[aria-label="Running"]')).not.toBeNull();
		expect(stack?.lastElementChild?.getAttribute("data-task-card-indicator")).toBe("uncommitted");
		await render(false, false);
		expect(container.querySelector("[data-task-card-status-stack]")).toBeNull();
	});

	it("shows the opted-in grey eye only while both icon settings are on", async () => {
		await render(false);
		act(() => {
			setCardListDisplay("keepSeenProjectReviewIcon", false);
			setCardListDisplay("keepSeenTaskReviewIcon", true);
		});
		expect(slot()?.querySelector(".text-card-icon .lucide-eye")).not.toBeNull();
		await render(false, false);
		expect(slot()?.querySelector("svg")).toBeNull();
		await render(false);
		act(() => setCardListDisplay("showNewResultNotifications", false));
		expect(slot()?.querySelector("svg")).toBeNull();
		await render(true);
		expect(slot()?.querySelector("svg")).toBeNull();
	});
});
