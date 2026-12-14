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

	const render = (unreadReview: boolean) =>
		act(() =>
			root.render(
				<TaskCardIndicators
					visual="review"
					label="Ready for review"
					showIcon
					tooltip={false}
					unreadReview={unreadReview}
				/>,
			),
		);
	const slot = () => container.querySelector('[data-task-card-indicator="status"]');

	it("hides a seen review eye by default and keeps a grey one when the setting is on", async () => {
		await render(false);
		expect(slot()?.classList.contains("sr-only")).toBe(true);

		await act(async () => {
			setCardListDisplay("keepSeenReviewIcon", true);
		});
		expect(slot()?.classList.contains("sr-only")).toBe(false);
		expect(slot()?.querySelector("svg")).not.toBeNull();
		expect(slot()?.querySelector(".text-card-icon")).not.toBeNull();

		await render(true);
		expect(slot()?.querySelector(".text-card-icon")).toBeNull();
		expect(slot()?.querySelector("svg")).not.toBeNull();
	});
});
