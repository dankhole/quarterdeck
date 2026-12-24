import { useEffect } from "react";
import type { AllTasksEntry } from "@/hooks/inbox/all-tasks-projection";

/** An open chat only counts as viewed when its window is in the foreground. */
export function useMarkViewedReview(entry: AllTasksEntry | undefined, markSeen: (entry: AllTasksEntry) => void): void {
	useEffect(() => {
		if (!entry) return;
		const markIfVisible = () => {
			if (document.visibilityState === "visible" && document.hasFocus()) markSeen(entry);
		};
		window.addEventListener("focus", markIfVisible);
		document.addEventListener("visibilitychange", markIfVisible);
		markIfVisible();
		return () => {
			window.removeEventListener("focus", markIfVisible);
			document.removeEventListener("visibilitychange", markIfVisible);
		};
	}, [entry, markSeen]);
}
