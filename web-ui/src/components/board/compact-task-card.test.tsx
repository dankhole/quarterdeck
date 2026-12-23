import { resolveTaskCardColor } from "@runtime-contract";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CompactTaskCard } from "@/components/board/compact-task-card";
import { UncommittedChangesIndicator } from "@/components/board/uncommitted-changes-indicator";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CARD_LIST_DISPLAY_STORAGE_KEY, setCardListDisplay } from "@/theme/card-list-display";

describe("CompactTaskCard", () => {
	it("wraps only when needed and shares the second line with controls unless metadata is present", () => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const title = "Investigate why the sidebar truncates long task titles";
		const container = document.createElement("div");
		const root = createRoot(container);
		try {
			const open = vi.fn();
			const edit = vi.fn();
			act(() =>
				root.render(
					<CompactTaskCard
						title={title}
						status="idle"
						agentLabel="Pi"
						onClick={open}
						actions={
							<button type="button" onClick={edit}>
								Edit title
							</button>
						}
					/>,
				),
			);
			const label = () => container.querySelector(`.kb-compact-task-title-row [title="${title}"]`);
			expect(label()?.classList.contains("truncate")).toBe(true);
			act(() => {
				setCardListDisplay("twoLineTitles", true);
			});
			const action = label()
				?.closest(".line-clamp-2")
				?.querySelector<HTMLButtonElement>("[data-board-card-footer] button");
			const trigger = container.querySelector<HTMLButtonElement>("button.kb-compact-task-trigger");
			expect(trigger?.getAttribute("aria-label")).toBe(title);
			expect(trigger?.contains(action ?? null)).toBe(false);
			act(() => action?.click());
			expect(edit).toHaveBeenCalledOnce();
			expect(open).not.toHaveBeenCalled();
			act(() => trigger?.click());
			expect(open).toHaveBeenCalledOnce();
			for (const details of [
				{ meta: <span>main</span> },
				{ projectLabel: "Project" },
				{ sharedLabel: "Shared project folder" },
			]) {
				act(() =>
					root.render(
						<CompactTaskCard title={title} status="idle" agentLabel="Pi" onClick={vi.fn()} {...details} />,
					),
				);
				expect(label()?.classList.contains("line-clamp-2")).toBe(true);
				expect(label()?.classList.contains("h-[2lh]")).toBe(false);
				expect(label()?.textContent).toBe(title);
				expect(container.querySelector(".kb-compact-task-inline-controls")).toBeNull();
			}
		} finally {
			act(() => root.unmount());
			window.localStorage.removeItem(CARD_LIST_DISPLAY_STORAGE_KEY);
			vi.unstubAllGlobals();
		}
	});

	it("uses the saved Board tint only when both tint preferences are on", () => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const container = document.createElement("div");
		const root = createRoot(container);
		const tintIdentity = { id: "task-1", colorIndex: 48 };
		try {
			act(() =>
				root.render(
					<CompactTaskCard
						title="Task"
						status="idle"
						agentLabel="Pi"
						tintIdentity={tintIdentity}
						onClick={vi.fn()}
					/>,
				),
			);
			const card = container.querySelector<HTMLElement>(".kb-compact-task-card")!;
			const tint = () => card.style.getPropertyValue("--task-card-tint");
			const expected = resolveTaskCardColor(tintIdentity.id, tintIdentity.colorIndex);
			expect(card.classList.contains("kb-board-card-tinted")).toBe(true);
			expect(tint()).toBe(expected);
			act(() => setCardListDisplay("tintSidebarCards", false));
			expect(tint()).toBe("");
			act(() => {
				setCardListDisplay("tintCardsByTask", false);
				setCardListDisplay("tintSidebarCards", true);
			});
			expect(tint()).toBe("");
			act(() => setCardListDisplay("tintCardsByTask", true));
			expect(tint()).toBe(expected);
		} finally {
			act(() => root.unmount());
			window.localStorage.removeItem(CARD_LIST_DISPLAY_STORAGE_KEY);
			vi.unstubAllGlobals();
		}
	});

	it("puts a complete project label and a folder icon on the second row when provided", () => {
		const title = "Retry checkout";
		const project = "International Partner Integrations";
		const container = document.createElement("div");
		container.innerHTML = renderToStaticMarkup(
			<CompactTaskCard
				title={title}
				status="failed"
				projectLabel={project}
				agentLabel="Pi"
				selected
				onClick={vi.fn()}
			/>,
		);
		const button = container.querySelector("button")!;
		const [first, second] = button.children;
		expect(button.getAttribute("aria-current")).toBe("true");
		expect(button.classList.contains("kb-compact-task-card")).toBe(true);
		expect(button.classList.contains("pt-2.5")).toBe(true);
		expect(button.classList.contains("px-3")).toBe(true);
		expect(button.classList.contains("pb-2")).toBe(true);
		expect(button.classList.contains("focus-visible:outline-offset-2")).toBe(true);
		expect(button.getAttribute("data-attention")).toBe("failed");
		expect(button.type).toBe("button");
		expect(button.title).toBe("Failed");
		expect(first?.textContent).toBe(title);
		expect(first?.querySelector("[data-task-status]")).toBeNull();
		expect(second?.querySelector('[role="img"][data-task-status="failed"]')?.getAttribute("aria-label")).toBe(
			"Failed",
		);
		expect(second?.classList.contains("kb-meta-text")).toBe(true);
		const projectLabel = second?.querySelector(`[title="${project}"]`);
		expect(projectLabel?.textContent).toBe(project);
		expect(projectLabel?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
		expect(second?.textContent).not.toContain("Pi");
	});

	it("centres the second-line indicators in fixed slots with status rightmost", () => {
		const container = document.createElement("div");
		container.innerHTML = renderToStaticMarkup(
			<TooltipProvider>
				<CompactTaskCard
					title="Pending reply"
					status="running"
					agentLabel="Pi"
					projectLabel="Tools"
					pinned
					dirtyIndicator={<UncommittedChangesIndicator changedFiles={3} />}
					restart={<button type="button" aria-label="Restart" />}
					onClick={vi.fn()}
				/>
			</TooltipProvider>,
		);
		const cluster = container.querySelector("[data-task-card-indicators]");
		expect(cluster?.parentElement?.classList.contains("row-start-2")).toBe(true);
		expect(cluster?.classList.contains("items-center")).toBe(true);
		expect(cluster?.classList.contains("gap-1.5")).toBe(true);
		const slots = Array.from(cluster?.children ?? []);
		expect(slots.map((slot) => slot.getAttribute("data-task-card-indicator"))).toEqual([
			"restart",
			"uncommitted",
			"pin",
			"status",
		]);
		for (const slot of slots) {
			expect(slot.classList.contains("size-4")).toBe(true);
			expect(slot.classList.contains("place-items-center")).toBe(true);
		}
		expect(cluster?.querySelector('[data-task-status="running"] svg')?.getAttribute("width")).toBe("14");
		expect(container.querySelector(".kb-compact-task-title-row")?.textContent).toBe("Pending reply");
	});

	it("scrolls the action rail just enough to show a focused action that is clipped", () => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		try {
			act(() =>
				root.render(
					<TooltipProvider>
						<CompactTaskCard
							title="Retry checkout"
							status="idle"
							agentLabel="Pi"
							meta={<span>main</span>}
							actions={["First", "Second", "Third"].map((name) => (
								<button key={name} type="button">
									{name}
								</button>
							))}
						/>
					</TooltipProvider>,
				),
			);
			const rail = container.querySelector<HTMLElement>(".kb-board-card-action-reveal");
			if (!rail) throw new Error("Expected an action rail");
			const buttons = Array.from(rail.querySelectorAll("button"));
			// A 40px rail at x=100 holding three 24px actions.
			rail.getBoundingClientRect = () => new DOMRect(100, 0, 40, 24);
			buttons.forEach((button, index) => {
				button.getBoundingClientRect = () => new DOMRect(100 + index * 24 - rail.scrollLeft, 0, 24, 24);
			});
			const scrollAfterFocus = [0, 1, 2, 1, 0].map((index) => {
				act(() => buttons[index]?.focus());
				return rail.scrollLeft;
			});
			expect(scrollAfterFocus).toEqual([0, 8, 32, 24, 0]);
		} finally {
			act(() => root.unmount());
			container.remove();
			vi.unstubAllGlobals();
		}
	});

	it("keeps full status available for keyboard focus on the task button without a second tab stop", () => {
		const container = document.createElement("div");
		container.innerHTML = renderToStaticMarkup(
			<CompactTaskCard
				title="Retry checkout"
				status="idle"
				statusLabel="Response sent"
				agentLabel="Pi"
				onClick={vi.fn()}
			/>,
		);
		const button = container.querySelector('button[title="Response sent"]');
		const icon = button?.querySelector('[data-task-status="idle"]');
		expect(icon?.getAttribute("aria-label")).toBe("Response sent");
		expect(icon?.hasAttribute("data-state")).toBe(false);
		expect(button?.classList.contains("kb-compact-task-trigger")).toBe(true);
		expect(button?.querySelector(".kb-card-status-on-focus")?.textContent).toBe("Response sent");
		expect(container.querySelectorAll("button, [tabindex]")).toHaveLength(1);
	});
});
