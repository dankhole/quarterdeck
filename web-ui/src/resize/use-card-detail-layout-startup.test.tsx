import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useCardDetailLayout } from "@/resize/use-card-detail-layout";
import { LocalStorageKey } from "@/storage/local-storage-store";

type Layout = ReturnType<typeof useCardDetailLayout>;

let container: HTMLDivElement;
let root: Root;
let latest: Layout | null = null;

function Probe({ selectedTaskId }: { selectedTaskId: string | null }) {
	latest = useCardDetailLayout({ selectedTaskId, projectSwitchCount: 0, isAllTasksSwitchPending: () => false });
	return null;
}

beforeEach(() => {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	latest = null;
	window.localStorage.clear();
	vi.unstubAllGlobals();
});

describe("useCardDetailLayout startup", () => {
	it("starts on Board with Activity when no task is restored", () => {
		act(() => root.render(<Probe selectedTaskId={null} />));
		expect(latest?.mainView).toBe("board");
		expect(latest?.sidebar).toBe("all_tasks");
	});

	it.each([null, "task-1"])(
		"opens Projects on explicit Board selection from Activity (task: %s)",
		(selectedTaskId) => {
			act(() => root.render(<Probe selectedTaskId={selectedTaskId} />));
			const setSelectedTaskId = vi.fn();
			act(() => latest?.setMainView("board", { showProjects: true, setSelectedTaskId }));
			expect(setSelectedTaskId).toHaveBeenCalledWith(null);
			expect(latest?.mainView).toBe("board");
			expect(latest?.sidebar).toBe("projects");
		},
	);

	it("shows Terminal for a task restored at mount and keeps the startup sidebar", () => {
		act(() => root.render(<Probe selectedTaskId="task-1" />));
		expect(latest?.mainView).toBe("terminal");
		expect(latest?.sidebar).toBe("all_tasks");
	});

	it.each(["all_tasks", "projects"] as const)(
		"collapses %s at 390px in Work without writing layout preferences",
		(previous) => {
			const media = Object.assign(new EventTarget(), { matches: false });
			const setWidth = (width: number) => {
				media.matches = width < 740;
				media.dispatchEvent(new Event("change"));
			};
			const matchMedia = vi.fn(() => media);
			vi.stubGlobal("matchMedia", matchMedia);
			setWidth(390);
			act(() => root.render(<Probe selectedTaskId={null} />));
			if (previous === "projects") act(() => latest?.toggleSidebar(previous));
			window.localStorage.setItem(LocalStorageKey.DetailMainView, "board");
			window.localStorage.setItem(LocalStorageKey.DetailSidebar, previous);
			const ratio = latest?.sidePanelRatio;

			act(() => latest?.setMainView("work"));
			expect(matchMedia).toHaveBeenCalledWith("(width < 740px)");
			expect(latest?.mainView).toBe("work");
			expect(latest?.sidebar).toBeNull();
			expect(latest?.visualSidebar).toBeNull();
			act(() => latest?.toggleSidebar(previous));
			expect(latest?.visualSidebar).toBe(previous);
			act(() => latest?.toggleSidebar(previous));
			expect(latest?.sidebar).toBeNull();
			expect(latest?.sidePanelRatio).toBe(ratio);
			expect(window.localStorage.getItem(LocalStorageKey.DetailMainView)).toBe("board");
			expect(window.localStorage.getItem(LocalStorageKey.DetailSidebar)).toBe(previous);

			act(() => setWidth(1440));
			expect(latest?.sidebar).toBe(previous);
		},
	);

	it("couples a later Board selection to Terminal and Tasks", () => {
		act(() => root.render(<Probe selectedTaskId={null} />));
		act(() => root.render(<Probe selectedTaskId="task-1" />));
		expect(latest?.mainView).toBe("terminal");
		expect(latest?.sidebar).toBe("task_column");
	});
});
