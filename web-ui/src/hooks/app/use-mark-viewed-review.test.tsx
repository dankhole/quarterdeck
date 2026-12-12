import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { AllTasksEntry } from "@/hooks/inbox/all-tasks-projection";
import { useMarkViewedReview } from "./use-mark-viewed-review";

it("marks the open result only when its window becomes both focused and visible", () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const focused = vi.spyOn(document, "hasFocus").mockReturnValue(false);
	const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
	const markSeen = vi.fn();
	const entry: AllTasksEntry = {
		key: "task",
		projectId: "project",
		projectName: "Project",
		projectUnavailable: false,
		taskId: "task",
		taskCreatedAt: 1,
		title: "Task",
		agentId: "pi",
		visual: "review",
		statusLabel: "Ready for review",
		waitingSince: 2,
		reviewMarker: "hook:2",
		unread: true,
	};
	function Harness({ viewed }: { viewed?: AllTasksEntry }) {
		useMarkViewedReview(viewed, markSeen);
		return null;
	}
	const root = createRoot(document.createElement("div"));
	try {
		act(() => root.render(<Harness viewed={entry} />));
		expect(markSeen).not.toHaveBeenCalled();
		focused.mockReturnValue(true);
		visibility.mockReturnValue("hidden");
		act(() => window.dispatchEvent(new Event("focus")));
		expect(markSeen).not.toHaveBeenCalled();
		visibility.mockReturnValue("visible");
		act(() => document.dispatchEvent(new Event("visibilitychange")));
		expect(markSeen).toHaveBeenCalledExactlyOnceWith(entry);
		act(() => root.render(<Harness />));
		act(() => window.dispatchEvent(new Event("focus")));
		expect(markSeen).toHaveBeenCalledTimes(1);
	} finally {
		act(() => root.unmount());
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	}
});
