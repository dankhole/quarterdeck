import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarProjectSwitcher } from "./sidebar-project-switcher";

const projects = [
	{ id: "p1", name: "client", displayName: "Store", path: "/west/client" },
	{ id: "p2", name: "Store", path: "/east/Store" },
	{ id: "p3", name: "Billing", path: "/west/billing" },
	{ id: "p4", name: "Legacy", path: "/west/legacy", availability: { status: "unavailable", reason: "missing" } },
] as const;

describe("SidebarProjectSwitcher", () => {
	let root: Root;
	let host: HTMLDivElement;
	const select = vi.fn();

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		select.mockClear();
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
	});

	afterEach(() => {
		act(() => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	});

	async function render(currentProjectId: string | null, loading = false) {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<SidebarProjectSwitcher
						projects={currentProjectId ? projects : []}
						currentProjectId={currentProjectId}
						onSelectProject={select}
						loading={loading}
					/>
				</TooltipProvider>,
			),
		);
		return host.querySelector("button")!;
	}

	it("disambiguates duplicate names by path and follows navigation, not a second selection state", async () => {
		const trigger = await render("p1");
		expect(trigger.getAttribute("aria-label")).toBe("Switch project: Store");
		expect(trigger.querySelector("svg.lucide-folder-kanban")).not.toBeNull();
		await act(async () => trigger.click());
		const menu = document.querySelector('[role="dialog"]')!;
		const choices = Array.from(menu.querySelectorAll("button"));
		expect(choices.map((button) => button.textContent)).toEqual([
			"Store — /west/client",
			"Store — /east/Store",
			"Billing",
			"Legacy (folder unavailable)",
		]);
		await act(async () => choices[1]?.click());
		expect(select).toHaveBeenCalledExactlyOnceWith("p2");
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect((await render("p3")).textContent).toBe("Billing");
	});

	it("keeps the header without a stale selectable name during startup or with no projects", async () => {
		const trigger = await render(null, true);
		expect(trigger.disabled).toBe(true);
		expect(trigger.textContent).toBe("Loading projects…");
		expect((await render(null)).textContent).toBe("No projects");
		expect(select).not.toHaveBeenCalled();
	});
});
