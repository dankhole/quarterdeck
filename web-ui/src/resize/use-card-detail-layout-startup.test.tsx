import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { useCardDetailLayout } from "@/resize/use-card-detail-layout";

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
});

describe("useCardDetailLayout startup", () => {
	it("starts on Board with All tasks when no task is restored", () => {
		act(() => root.render(<Probe selectedTaskId={null} />));
		expect(latest?.mainView).toBe("board");
		expect(latest?.sidebar).toBe("all_tasks");
	});

	it("shows Terminal for a task restored at mount and keeps the startup sidebar", () => {
		act(() => root.render(<Probe selectedTaskId="task-1" />));
		expect(latest?.mainView).toBe("terminal");
		expect(latest?.sidebar).toBe("all_tasks");
	});

	it("couples a later Board selection to Terminal and Tasks", () => {
		act(() => root.render(<Probe selectedTaskId={null} />));
		act(() => root.render(<Probe selectedTaskId="task-1" />));
		expect(latest?.mainView).toBe("terminal");
		expect(latest?.sidebar).toBe("task_column");
	});
});
