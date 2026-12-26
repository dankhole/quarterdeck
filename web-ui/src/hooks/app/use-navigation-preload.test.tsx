import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useNavigationPreload } from "./use-navigation-preload";

describe("navigation preload intent", () => {
	let container: HTMLDivElement;
	let root: Root;
	const request = vi.fn();
	function Row({ generation = "1" }: { generation?: string }) {
		const handlers = useNavigationPreload({ id: "task", generation, request });
		return (
			<div {...handlers}>
				<button type="button">Open</button>
				<button type="button">Action</button>
			</div>
		);
	}
	beforeEach(() => {
		vi.useFakeTimers();
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		act(() => root.render(<Row />));
	});
	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
		vi.useRealTimers();
		vi.clearAllMocks();
	});

	it("shares the delay and lifetime between hover and focus within the card", () => {
		const buttons = container.querySelectorAll("button");
		const open = buttons.item(0);
		const action = buttons.item(1);
		open.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
		vi.advanceTimersByTime(60);
		open.focus();
		open.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
		vi.advanceTimersByTime(50);
		expect(request).toHaveBeenCalledExactlyOnceWith("task");
		action.focus();
		action.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
		action.blur();
		vi.advanceTimersByTime(200);
		expect(request).toHaveBeenCalledOnce();
		action.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
		open.focus();
		vi.advanceTimersByTime(200);
		expect(request).toHaveBeenCalledTimes(2);
	});

	it("does not retarget a pending hint on replacement or fire it after unmount", () => {
		const button = container.querySelector("button")!;
		button.focus();
		act(() => root.render(<Row generation="2" />));
		vi.advanceTimersByTime(200);
		button.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
		act(() => root.render(null));
		vi.advanceTimersByTime(200);
		expect(request).not.toHaveBeenCalled();
	});
});
