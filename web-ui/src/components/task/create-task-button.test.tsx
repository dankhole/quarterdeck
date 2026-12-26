import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CreateTaskButton } from "@/components/task/create-task-button";

describe("CreateTaskButton", () => {
	it("keeps the label on one line and hides only the visual shortcut in narrow sidebars", () => {
		const container = document.createElement("div");
		container.innerHTML = renderToStaticMarkup(<CreateTaskButton onClick={() => {}} />);
		const button = container.querySelector('button[aria-label="Create task"]');
		expect(button?.classList.contains("whitespace-nowrap")).toBe(true);
		expect(button?.getAttribute("aria-keyshortcuts")).toBe("Alt+C");
		expect(button?.getAttribute("title")).toBe("Create task (Alt+C)");
		expect(button?.parentElement?.classList.contains("@container/create-task")).toBe(true);
		expect(button?.className.split(" ")).toEqual(
			expect.arrayContaining([
				"bg-surface-2",
				"border-border-bright",
				"text-text-primary",
				"font-ui",
				"h-9",
				"pointer-coarse:h-11",
				"rounded-lg",
				"shadow-sm",
			]),
		);
		expect(button?.querySelector("svg")?.classList.contains("text-accent")).toBe(true);
		expect(button?.classList.contains("bg-readable-action")).toBe(false);
		expect(button?.querySelector("kbd")?.classList.contains("kb-meta-text")).toBe(true);
		expect(button?.querySelector("kbd")?.textContent).toBe("Alt+C");
		expect(button?.querySelector("kbd")?.classList.contains("@max-[11rem]/create-task:hidden")).toBe(true);
	});
});
