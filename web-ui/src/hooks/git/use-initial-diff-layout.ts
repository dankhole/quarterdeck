import { type RefCallback, useCallback, useState } from "react";
import type { DiffViewMode } from "@/components/git/panels/diff-viewer-utils";

const NARROW_DIFF_PANE_WIDTH = 720;

/** Use the first measurable pane width; an explicit choice always takes precedence. */
export function useInitialDiffLayout(wideMode: DiffViewMode = "split") {
	const [mode, setViewMode] = useState<DiffViewMode | null>(null);
	const paneRef: RefCallback<HTMLDivElement> = useCallback(
		(pane: HTMLDivElement | null) => {
			if (!pane || mode !== null) return;
			const measure = () => {
				const width = pane.clientWidth;
				if (width <= 0) return false;
				setViewMode((current) => current ?? (width < NARROW_DIFF_PANE_WIDTH ? "unified" : wideMode));
				return true;
			};
			if (measure() || typeof ResizeObserver === "undefined") return;
			const observer = new ResizeObserver(() => {
				if (measure()) observer.disconnect();
			});
			observer.observe(pane);
			return () => observer.disconnect();
		},
		[mode, wideMode],
	);
	return { paneRef, viewMode: mode ?? "unified", setViewMode };
}
