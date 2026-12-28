import { act, type ReactNode, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiagnosticsPanel } from "@/components/diagnostics/diagnostics-panel";
import { DiagnosticsShelf } from "@/components/diagnostics/diagnostics-shelf";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { getBrowserDiagnosticsSnapshot } from "@/diagnostics";
import type { UseDiagnosticsResult } from "@/hooks/diagnostics";
import { LocalStorageKey } from "@/storage/local-storage-store";

const WIDTH_KEY = LocalStorageKey.DiagnosticsPanelWidth;
const mocks = vi.hoisted(() => ({ useDialogContext: vi.fn() }));
vi.mock("@/providers/dialog-provider", () => ({ useDialogContext: mocks.useDialogContext }));
vi.mock("@/providers/surface-navigation-provider", () => ({
	useSurfaceNavigationContext: () => ({ sidebar: "task_column" }),
}));
vi.mock("@/components/debug/debug-dialog", () => ({
	DebugDialog: ({ open }: { open: boolean }) => (open ? <div data-testid="debug-dialog" /> : null),
}));

function createDiagnostics(): UseDiagnosticsResult {
	return {
		state: getBrowserDiagnosticsSnapshot(),
		isPanelOpen: true,
		activeTab: "timeline",
		setActiveTab: vi.fn(),
		filteredEntries: [],
		entryCount: 0,
		availableNames: [],
		levelFilter: "all",
		sourceFilter: "all",
		nameFilter: "",
		searchText: "",
		isRefreshing: false,
		isExporting: false,
		isChangingRecording: false,
		openPanel: vi.fn(),
		closePanel: vi.fn(),
		togglePanel: vi.fn(),
		clearView: vi.fn(),
		setLevelFilter: vi.fn(),
		setSourceFilter: vi.fn(),
		setNameFilter: vi.fn(),
		setSearchText: vi.fn(),
		setConsoleLogLevel: vi.fn(),
		refresh: vi.fn().mockResolvedValue(undefined),
		exportBundle: vi.fn().mockResolvedValue(undefined),
		startDeepRecording: vi.fn().mockResolvedValue(undefined),
		stopDeepRecording: vi.fn().mockResolvedValue(undefined),
	};
}

function resizeFrom(handle: HTMLElement, startX: number, endX: number) {
	act(() => {
		handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: startX }));
		window.dispatchEvent(new MouseEvent("mousemove", { clientX: endX }));
		window.dispatchEvent(new MouseEvent("mouseup", { clientX: endX }));
	});
}

function SettingsHandoffFixture({ diagnostics }: { diagnostics: UseDiagnosticsResult }) {
	const [open, setOpen] = useState(false);
	const [activeTab, setActiveTab] = useState(diagnostics.activeTab);
	const opener = useRef<HTMLButtonElement>(null);
	const panelState = { ...diagnostics, activeTab, setActiveTab };
	mocks.useDialogContext.mockReturnValue({ diagnostics: panelState, isDebugDialogOpen: false });
	return (
		<TooltipProvider>
			<div className="kb-workspace">
				<DiagnosticsShelf hidePanel={open} />
			</div>
			<Dialog open onOpenChange={() => {}}>
				<DialogHeader title="Settings" />
				<button type="button" ref={opener} onClick={() => setOpen(true)}>
					Open Diagnostics
				</button>
			</Dialog>
			<Dialog
				open={open}
				onOpenChange={setOpen}
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					opener.current?.focus({ preventScroll: true });
				}}
			>
				<DialogHeader title="Diagnostics" />
				<DiagnosticsPanel diagnostics={panelState} sidebar={null} embedded />
			</Dialog>
		</TooltipProvider>
	);
}

function agentTerminal({ shell = false, shellExpanded = false } = {}) {
	return (
		<section aria-label="Task terminal">
			<div className="kb-task-terminal-stack">
				<div role="region" aria-label="Agent terminal" inert={shellExpanded}>
					<div className="kb-terminal-container" />
				</div>
				{shell && <section aria-label="Task terminals" />}
			</div>
		</section>
	);
}

function findButton(root: ParentNode, label: string) {
	const button = [...root.querySelectorAll("button")].find((node) => node.textContent === label);
	if (!button) throw new Error(`Missing ${label} button`);
	return button;
}

describe("Diagnostics workspace layout", () => {
	let container: HTMLDivElement;
	let root: Root;
	let viewportWidth: number;
	let sidebarEnd: number;
	let resizeCallbacks: Set<() => void>;

	beforeEach(() => {
		viewportWidth = 1920;
		sidebarEnd = 315;
		resizeCallbacks = new Set();
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(private readonly callback: () => void) {}
				observe(target: Element) {
					if (target.classList.contains("kb-workspace")) resizeCallbacks.add(this.callback);
				}
				unobserve() {}
				disconnect() {
					resizeCallbacks.delete(this.callback);
				}
			},
		);
		vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
			if (this.classList.contains("kb-workspace")) return new DOMRect(0, 0, viewportWidth, 720);
			if (this.classList.contains("kb-sidebar-rail")) return new DOMRect(0, 0, 56, 720);
			if (this.classList.contains("kb-sidebar-header")) return new DOMRect(56, 0, sidebarEnd - 56, 46);
			return new DOMRect();
		});
		const paneRect = new DOMRect(315, 46, 900, 400);
		vi.spyOn(Element.prototype, "getClientRects").mockReturnValue(
			Object.assign([paneRect], {
				item: (index: number) => (index === 0 ? paneRect : null),
			}),
		);
		window.localStorage.removeItem(WIDTH_KEY);
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		window.localStorage.removeItem(WIDTH_KEY);
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	function renderPanel(panes?: ReactNode) {
		const diagnostics = createDiagnostics();
		act(() => {
			root.render(
				<TooltipProvider>
					<div className="kb-workspace">
						<nav className="kb-sidebar-rail" />
						<div className="kb-sidebar-header" />
						<div data-testid="terminal-area">{panes}</div>
						<DiagnosticsPanel diagnostics={diagnostics} sidebar="task_column" />
					</div>
					<div id="kb-persistent-terminal-parking-root" aria-hidden="true">
						<div className="xterm" />
					</div>
				</TooltipProvider>,
			);
		});
		const panel = container.querySelector<HTMLElement>('[data-testid="diagnostics-panel"]');
		const aside = panel?.querySelector("aside");
		if (!panel || !aside) throw new Error("Diagnostics did not mount");
		return { panel, aside };
	}

	it("keeps the active event filter visible and removable when its last record disappears", () => {
		const diagnostics = { ...createDiagnostics(), nameFilter: "example.event" };
		const render = (availableNames: string[]) =>
			act(() => {
				root.render(
					<TooltipProvider>
						<DiagnosticsPanel diagnostics={{ ...diagnostics, availableNames }} sidebar={null} embedded />
					</TooltipProvider>,
				);
			});
		render(["example.event"]);
		const select = container.querySelector<HTMLSelectElement>('[aria-label="Diagnostic event filter"]');
		if (!select) throw new Error("Missing event filter");
		expect(select.options).toHaveLength(2);
		render([]);
		expect(select.value).toBe("example.event");
		act(() => {
			select.value = "";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(diagnostics.setNameFilter).toHaveBeenCalledWith("");
	});

	function resizeWorkspace(width: number) {
		viewportWidth = width;
		act(() => {
			for (const callback of resizeCallbacks) callback();
		});
	}

	it("docks below the terminal at 1280 and only restores the saved right width on explicit request", () => {
		viewportWidth = 1280;
		window.localStorage.setItem(WIDTH_KEY, "640");
		const { panel, aside } = renderPanel(agentTerminal());
		expect(panel.dataset.diagnosticsDock).toBe("bottom");
		expect(aside.style.width).toBe("100%");
		expect(panel.querySelector('[role="separator"]')).toBeNull();
		expect(panel.textContent).not.toContain("Dock right");

		resizeWorkspace(1920);
		expect(panel.dataset.diagnosticsDock).toBe("bottom");
		act(() => findButton(panel, "Dock right").click());
		expect(panel.dataset.diagnosticsDock).toBe("right");
		expect(aside.style.width).toBe("640px");
		expect(window.localStorage.getItem(WIDTH_KEY)).toBe("640");
	});

	it("ignores parked and hidden sessions, and reacts when the Home terminal or a Git pin opens", async () => {
		const { panel } = renderPanel(<div hidden>{agentTerminal()}</div>);
		expect(panel.dataset.diagnosticsDock).toBe("right");

		await act(async () => renderPanel(<section aria-label="Home terminal" />));
		expect(panel.dataset.diagnosticsDock).toBe("bottom");
		const dockControl = findButton(panel, "Dock right");
		act(() => {
			dockControl.focus();
			dockControl.click();
		});
		expect(panel.dataset.diagnosticsDock).toBe("right");
		expect(findButton(panel, "Dock below")).toBe(dockControl);
		expect(document.activeElement).toBe(dockControl);
		act(() => dockControl.click());
		expect(panel.dataset.diagnosticsDock).toBe("bottom");

		await act(async () => renderPanel());
		expect(panel.dataset.diagnosticsDock).toBe("right");
		await act(async () =>
			renderPanel(
				<section aria-label="Task terminal">
					<div className="kb-task-terminal-stack">
						<section aria-label="Task terminals" />
					</div>
				</section>,
			),
		);
		expect(panel.dataset.diagnosticsDock).toBe("bottom");
		expect(panel.dataset.diagnosticsSplitTerminal).toBeUndefined();
	});

	it("keeps the split height constraint when expanding Diagnostics but not when the shell covers the agent", async () => {
		viewportWidth = 1280;
		const { panel } = renderPanel(agentTerminal({ shell: true }));
		expect(panel.dataset.diagnosticsSplitTerminal).toBe("true");
		act(() => findButton(panel, "Expand").click());
		expect(panel.dataset.diagnosticsExpanded).toBe("true");
		expect(panel.dataset.diagnosticsSplitTerminal).toBe("true");

		await act(async () => renderPanel(agentTerminal({ shell: true, shellExpanded: true })));
		expect(panel.dataset.diagnosticsSplitTerminal).toBeUndefined();
		expect(panel.dataset.diagnosticsDock).toBe("bottom");
	});

	it("keeps the panel and workspace mounted and focus on the control across expansion and collapse", () => {
		const { panel, aside } = renderPanel();
		const terminalArea = container.querySelector('[data-testid="terminal-area"]');
		const expand = panel.querySelector<HTMLButtonElement>('[aria-label="Expand diagnostics"]');
		if (!expand) throw new Error("Expand control did not mount");
		expect(aside.style.width).toBe("420px");
		act(() => {
			expand.focus();
			expand.click();
		});
		expect(panel.dataset.diagnosticsDock).toBe("bottom");
		expect(panel.dataset.diagnosticsExpanded).toBe("true");
		expect(panel.querySelector('[aria-label="Collapse diagnostics"]')).toBe(expand);
		expect(document.activeElement).toBe(expand);

		act(() => expand.click());
		expect(panel.dataset.diagnosticsDock).toBe("right");
		expect(aside.style.width).toBe("420px");
		expect(aside.isConnected).toBe(true);
		expect(container.querySelector('[data-testid="terminal-area"]')).toBe(terminalArea);
		expect(window.localStorage.getItem(WIDTH_KEY)).toBeNull();
	});

	it("resizes the right dock from the keyboard and resets to its default on double-click", () => {
		const { panel, aside } = renderPanel();
		const handle = panel.querySelector<HTMLElement>('[role="separator"]');
		if (!handle) throw new Error("Resize handle did not mount");
		expect(handle.tabIndex).toBe(0);
		act(() => handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
		expect(aside.style.width).toBe("444px");
		expect(window.localStorage.getItem(WIDTH_KEY)).toBe("444");

		act(() => handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
		expect(aside.style.width).toBe("420px");
	});

	it.each(["Escape", "X"])(
		"keeps one panel during the Settings handoff and returns focus after %s",
		async (dismiss) => {
			window.localStorage.setItem(WIDTH_KEY, "640");
			const diagnostics = createDiagnostics();
			await act(async () => root.render(<SettingsHandoffFixture diagnostics={diagnostics} />));
			const settings = document.querySelector('[role="dialog"]');
			const opener = [...(settings?.querySelectorAll("button") ?? [])].find(
				(button) => button.textContent === "Open Diagnostics",
			);
			if (!opener) throw new Error("Settings Diagnostics opener did not mount");
			expect(container.querySelector('[data-diagnostics-dock="right"] aside')?.getAttribute("style")).toContain(
				"640px",
			);

			const drawer = container.querySelector('[data-diagnostics-dock="right"]');
			if (!drawer) throw new Error("Workspace Diagnostics did not mount");
			await act(async () => findButton(drawer, "Health").click());
			await act(async () => opener.click());
			const embedded = document.querySelector<HTMLElement>("[data-diagnostics-embedded]");
			if (!embedded) throw new Error("Diagnostics dialog did not mount");
			const diagnosticDialog = embedded.closest('[role="dialog"]');
			const close = diagnosticDialog?.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]');
			if (!close) throw new Error("Diagnostics dialog header did not mount");
			expect(document.querySelectorAll('[data-testid="diagnostics-panel"]')).toHaveLength(1);
			expect(embedded.style.width).toBe("");
			expect(embedded.dataset.diagnosticsDock).toBeUndefined();
			expect(resizeCallbacks.size).toBe(0);
			expect(
				embedded.querySelector(
					'[role="separator"], [aria-label="Expand diagnostics"], [aria-label="Close diagnostics"]',
				),
			).toBeNull();
			expect(embedded.textContent).toContain("Browser stream");
			await act(async () => findButton(embedded, "System").click());

			await act(async () => {
				if (dismiss === "X") close.click();
				else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
			});
			await vi.waitFor(() => expect(document.activeElement).toBe(opener));
			expect(settings?.isConnected).toBe(true);
			expect(embedded.isConnected).toBe(false);
			const restoredDrawer = container.querySelector('[data-diagnostics-dock="right"] aside');
			expect(restoredDrawer?.getAttribute("style")).toContain("640px");
			expect(restoredDrawer?.textContent).toContain("Refresh to collect live subsystem snapshots.");
			expect(diagnostics.closePanel).not.toHaveBeenCalled();
			expect(window.localStorage.getItem(WIDTH_KEY)).toBe("640");
		},
	);

	it("cancels an in-flight right resize and restores body styles if the splitter disappears", () => {
		document.body.style.cursor = "default";
		document.body.style.userSelect = "auto";
		window.localStorage.setItem(WIDTH_KEY, "600");
		const { panel, aside } = renderPanel();
		const handle = panel.querySelector<HTMLElement>('[role="separator"]');
		if (!handle) throw new Error("Resize handle did not mount");
		try {
			act(() => {
				handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 1000 }));
				window.dispatchEvent(new MouseEvent("mousemove", { clientX: 1100 }));
			});
			expect(aside.style.width).toBe("500px");
			expect(document.body.style.cursor).toBe("ew-resize");
			resizeWorkspace(1280);
			expect(panel.querySelector('[role="separator"]')).toBeNull();
			expect(document.body.style.cursor).toBe("default");
			expect(document.body.style.userSelect).toBe("auto");
			act(() => window.dispatchEvent(new MouseEvent("mouseup", { clientX: 1100 })));
			resizeWorkspace(1920);
			expect(aside.style.width).toBe("600px");
			expect(window.localStorage.getItem(WIDTH_KEY)).toBe("600");
		} finally {
			document.body.style.cursor = "";
			document.body.style.userSelect = "";
		}
	});

	it("commits a drag against the current width cap when the splitter stays visible", () => {
		const { panel, aside } = renderPanel();
		const handle = panel.querySelector<HTMLElement>('[role="separator"]');
		if (!handle) throw new Error("Resize handle did not mount");
		act(() => handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 1000 })));
		resizeWorkspace(1700);
		act(() => window.dispatchEvent(new MouseEvent("mouseup", { clientX: 820 })));
		expect(aside.style.width).toBe("484px");
		expect(window.localStorage.getItem(WIDTH_KEY)).toBe("484");
	});

	it("caps an oversized preference without saving the cap; persists an intentional smaller drag", () => {
		viewportWidth = 1700;
		window.localStorage.setItem(WIDTH_KEY, "680");
		const { panel, aside } = renderPanel();
		const handle = panel.querySelector<HTMLElement>('[role="separator"]');
		if (!handle) throw new Error("Resize handle did not mount");
		expect(aside.style.width).toBe("484px");
		resizeFrom(handle, 1216, 1116);
		expect(window.localStorage.getItem(WIDTH_KEY)).toBe("680");

		resizeFrom(handle, 1216, 1276);
		expect(aside.style.width).toBe("424px");
		expect(window.localStorage.getItem(WIDTH_KEY)).toBe("424");
		resizeWorkspace(1920);
		expect(aside.style.width).toBe("424px");
	});
});
