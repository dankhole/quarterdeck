import { useEffect } from "react";
import { GitView } from "@/components/git/deferred-repository-views";

// Leave initial Board interaction alone. Missing idle time is fine: navigation
// always has its own demand path and never waits for this schedule.
const BOARD_SETTLE_MS = 750;

export function useGitViewPreload(readyProjectId: string | null): void {
	useEffect(() => {
		if (!readyProjectId || typeof window.requestIdleCallback !== "function") return;
		let idle: number | undefined;
		const timer = window.setTimeout(() => {
			idle = window.requestIdleCallback(() => {
				if (document.visibilityState === "visible") void GitView.preload();
			});
		}, BOARD_SETTLE_MS);
		return () => {
			window.clearTimeout(timer);
			if (idle !== undefined) window.cancelIdleCallback(idle);
		};
	}, [readyProjectId]);
}
