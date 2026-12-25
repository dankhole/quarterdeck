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
				{ project: { id: "project-id", name: "Project" } },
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

	it("keeps the no-metadata title and action rail separate from its accessible focus status", () => {
		const container = document.createElement("div");
		try {
			setCardListDisplay("twoLineTitles", true);
			container.innerHTML = renderToStaticMarkup(
				<TooltipProvider>
					<CompactTaskCard
						title="Review this unusually long title in the sidebar"
						status="failed"
						statusLabel="Restart required"
						agentLabel=""
						pinned
						onUnpin={vi.fn()}
						onClick={vi.fn()}
						actions={<button type="button">Move to Trash</button>}
					/>
				</TooltipProvider>,
			);
			const card = container.querySelector(".kb-compact-task-card.kb-compact-task-body")!;
			const trigger = card.querySelector(".kb-compact-task-trigger")!;
			expect(card.hasAttribute("data-task-card-meta")).toBe(false);
			expect(card.querySelector(".kb-compact-task-title-row")?.textContent).toContain(
				"Review this unusually long title",
			);
			expect(trigger.contains(card.querySelector("[data-board-card-footer] button"))).toBe(false);
			expect(trigger.querySelector(".kb-card-status-on-focus")?.textContent).toBe("Restart required");
			expect(card.querySelector('[aria-label="Unpin task"]')).not.toBeNull();
			container.innerHTML = renderToStaticMarkup(
				<CompactTaskCard
					title="Launch did not succeed"
					status="failed"
					agentLabel=""
					titleAccessory={<span role="img" aria-label="Launch warning" />}
					actions={<button type="button">Retry</button>}
					onClick={vi.fn()}
				/>,
			);
			expect(container.querySelector("[data-task-card-title-accessory]")).not.toBeNull();
			expect(container.querySelector(".kb-compact-task-footer button")?.textContent).toBe("Retry");
		} finally {
			window.localStorage.removeItem(CARD_LIST_DISPLAY_STORAGE_KEY);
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
				project={{ id: "integrations", name: project }}
				agentLabel="Pi"
				selected
				onClick={vi.fn()}
			/>,
		);
		const button = container.querySelector("button")!;
		const shell = container.querySelector<HTMLElement>('.kb-compact-task-card[data-task-card-style="dock"]')!;
		const [first, second] = button.children;
		expect(button.getAttribute("aria-current")).toBe("true");
		expect(shell.classList.contains("pt-2.5")).toBe(false);
		expect(shell.classList.contains("px-3")).toBe(true);
		expect(shell.classList.contains("pb-2")).toBe(true);
		expect(shell.getAttribute("data-attention")).toBe("failed");
		expect(button.type).toBe("button");
		expect(button.title).toBe("Failed");
		expect(first?.textContent).toBe(title);
		expect(first?.querySelector("[data-task-status]")).toBeNull();
		expect(shell.querySelector('[role="img"][data-task-status="failed"]')?.getAttribute("aria-label")).toBe("Failed");
		expect(second?.classList.contains("kb-meta-text")).toBe(true);
		const projectLabel = second?.querySelector(`[title="${project}"]`);
		expect(projectLabel?.textContent).toBe(project);
		expect(projectLabel?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
		expect(projectLabel?.querySelector("svg")?.classList.contains("lucide-folder-kanban")).toBe(true);
		expect((projectLabel as HTMLElement).style.getPropertyValue("--project-identity-color")).toBe(
			resolveTaskCardColor("integrations"),
		);
		expect(second?.textContent).not.toContain("Pi");
	});

	it("stacks FileDiff below status outside the task button, while keeping restart and pin in the footer", () => {
		const container = document.createElement("div");
		container.innerHTML = renderToStaticMarkup(
			<TooltipProvider>
				<CompactTaskCard
					title="Pending reply"
					status="running"
					agentLabel="Pi"
					project={{ id: "tools", name: "Tools" }}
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
		const stack = cluster?.querySelector("[data-task-card-status-stack]");
		expect(Array.from(stack?.children ?? [], (slot) => slot.getAttribute("data-task-card-indicator"))).toEqual([
			"status",
			"uncommitted",
		]);
		expect(stack?.querySelector(".lucide-file-diff")).not.toBeNull();
		expect(container.querySelector(".kb-compact-task-trigger")?.contains(stack ?? null)).toBe(false);
		const slots = Array.from(cluster?.querySelectorAll("[data-task-card-indicator]") ?? []);
		expect(slots.map((slot) => slot.getAttribute("data-task-card-indicator"))).toEqual([
			"restart",
			"pin",
			"status",
			"uncommitted",
		]);
		for (const slot of slots) {
			expect(slot.classList.contains("size-4")).toBe(true);
			expect(slot.classList.contains("place-items-center")).toBe(true);
		}
		expect(cluster?.querySelector('[data-task-status="running"] svg')?.getAttribute("width")).toBe("14");
		expect(container.querySelector(".kb-compact-task-title-row")?.textContent).toBe("Pending reply");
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
		const icon = container.querySelector('[data-task-status="idle"]');
		expect(icon?.getAttribute("aria-label")).toBe("Response sent");
		expect(button?.contains(icon ?? null)).toBe(false);
		expect(icon?.hasAttribute("data-state")).toBe(false);
		expect(button?.classList.contains("kb-compact-task-trigger")).toBe(true);
		expect(button?.querySelector(".kb-card-status-on-focus")?.textContent).toBe("Response sent");
		expect(container.querySelectorAll("button, [tabindex]")).toHaveLength(1);
	});
});
