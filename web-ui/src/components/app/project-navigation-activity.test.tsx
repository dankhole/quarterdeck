import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectNavigationActivity } from "@/components/app/project-navigation-activity";
import { CARD_LIST_DISPLAY_STORAGE_KEY, setCardListDisplay } from "@/theme/card-list-display";

const counts = { inProgress: 0, review: 3, needsInput: 0, error: 0 };

describe("ProjectNavigationActivity review eye", () => {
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

	const render = (unreadReviewCount: number) =>
		act(() =>
			root.render(<ProjectNavigationActivity id="a" counts={counts} unreadReviewCount={unreadReviewCount} />),
		);
	const eye = () => container.querySelector('[data-task-status="review"]');

	it("shows a grey review count by default and keeps the unseen count when opted out", async () => {
		await render(0);
		expect(eye()?.classList.contains("text-text-secondary")).toBe(true);
		expect(container.textContent).toContain("3");
		await act(async () => {
			setCardListDisplay("keepSeenTaskReviewIcon", true);
		});
		expect(eye()?.classList.contains("text-text-secondary")).toBe(true);
		await act(async () => {
			setCardListDisplay("keepSeenProjectReviewIcon", false);
		});
		expect(eye()).toBeNull();
		await render(2);
		expect(eye()?.classList.contains("text-text-secondary")).toBe(false);
		expect(container.textContent).toContain("2");
	});
});
