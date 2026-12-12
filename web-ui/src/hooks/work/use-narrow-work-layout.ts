import { type RefObject, useLayoutEffect, useState, useSyncExternalStore } from "react";

// Keep JS visibility decisions aligned with the 740px Work container queries.
const WORK_LAYOUT_BREAKPOINT = 740;
const NARROW_WORK_VIEWPORT = `(width < ${WORK_LAYOUT_BREAKPOINT}px)`;

function subscribeToWorkViewport(change: () => void) {
	const query = window.matchMedia?.(NARROW_WORK_VIEWPORT);
	query?.addEventListener("change", change);
	return () => query?.removeEventListener("change", change);
}

function isNarrowWorkViewport() {
	return window.matchMedia?.(NARROW_WORK_VIEWPORT).matches ?? false;
}

/** Use the window width to decide if opening Work should collapse the app side panel. */
export function useNarrowWorkViewport(): boolean {
	return useSyncExternalStore(subscribeToWorkViewport, isNarrowWorkViewport);
}

/** Use the pane width to decide whether Work can display both list and detail. */
export function useNarrowWorkLayout(container: RefObject<HTMLElement | null>): boolean {
	const [narrow, setNarrow] = useState(false);
	useLayoutEffect(() => {
		const node = container.current;
		if (!node) return;
		const measure = (width: number) => {
			if (width > 0) setNarrow(width < WORK_LAYOUT_BREAKPOINT);
		};
		measure(node.getBoundingClientRect().width);
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(([entry]) => {
			if (entry) measure(entry.contentRect.width);
		});
		observer.observe(node);
		return () => observer.disconnect();
	}, [container]);
	return narrow;
}
