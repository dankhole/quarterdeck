import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectNavigationActivity } from "@/components/app/project-navigation-activity";
import { installTestClassicStyle } from "@/test-utils/classic-style";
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
	const eye = () => container.querySelector<HTMLElement>('[role="img"][title$="ready for review"]');

	it("keeps the review-ready total on the eye while unread turns change its tone and accessible label", () => {
		render(0);
		expect(eye()?.textContent).toBe("3");
		expect(eye()?.classList.contains("text-text-secondary")).toBe(true);
		expect(eye()?.getAttribute("title")).toBe("0 unread of 3 ready for review");
		expect(container.querySelector('[role="group"]')?.getAttribute("aria-label")).toBe(
			"0 unread of 3 ready for review",
		);
		render(2);
		expect(eye()?.textContent).toBe("3");
		expect(eye()?.classList.contains("text-readable-status-green")).toBe(true);
		expect(eye()?.getAttribute("aria-label")).toBe("2 unread of 3 ready for review");
		expect(eye()?.getAttribute("title")).toBe("2 unread of 3 ready for review");
	});

	it("keeps existing icon and notification preferences independent", () => {
		render(0);
		act(() => setCardListDisplay("keepSeenTaskReviewIcon", true));
		expect(eye()?.classList.contains("text-text-secondary")).toBe(true);
		act(() => setCardListDisplay("keepSeenProjectReviewIcon", false));
		expect(eye()).toBeNull();
		render(1);
		expect(eye()?.textContent).toBe("3");
		act(() => setCardListDisplay("showNewResultNotifications", false));
		expect(eye()).toBeNull();
		act(() => {
			setCardListDisplay("showNewResultNotifications", true);
			setCardListDisplay("showStatusIcons", false);
		});
		expect(eye()).toBeNull();
		expect(container.querySelector('[role="group"]')?.getAttribute("aria-label")).toBe(
			"1 unread of 3 ready for review",
		);
	});

	it("keeps unread attention ahead of a zero board snapshot and never reports more unread than total", () => {
		act(() =>
			root.render(<ProjectNavigationActivity id="a" counts={{ ...counts, review: 0 }} unreadReviewCount={2} />),
		);
		expect(eye()?.textContent).toBe("2");
		expect(eye()?.getAttribute("aria-label")).toBe("2 unread of 2 ready for review");
		render(5);
		expect(eye()?.textContent).toBe("3");
		expect(eye()?.getAttribute("aria-label")).toBe("3 unread of 3 ready for review");
	});

	it("preserves Classic review badge counts and labels", ({ onTestFinished }) => {
		const classic = installTestClassicStyle();
		onTestFinished(classic.dispose);
		render(2);
		expect(eye()?.textContent).toBe("R|3");
		expect(eye()?.getAttribute("aria-label")).toBe("3 ready for review");
		act(() => {
			setCardListDisplay("showNewResultNotifications", false);
			setCardListDisplay("keepSeenProjectReviewIcon", false);
		});
		expect(eye()?.textContent).toBe("R|3");
	});
});
