import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ProjectNavigationPanel } from "@/components/app/project-navigation-panel";
import type { RuntimeProjectSummary } from "@/runtime/types";

vi.mock("@/resize/layout-customizations", () => ({
	useLayoutResetEffect: () => {},
}));

const PROJECTS: RuntimeProjectSummary[] = [
	{
		id: "project-1",
		name: "Quarterdeck",
		path: "/tmp/quarterdeck",
		boardRevision: 0,
		taskCounts: {
			in_progress: 0,
			review: 0,
			trash: 0,
		},
	},
];

describe("ProjectNavigationPanel", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;
	let previousAppVersion: unknown;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		previousAppVersion = (globalThis as typeof globalThis & { __APP_VERSION__?: unknown }).__APP_VERSION__;
		(globalThis as typeof globalThis & { __APP_VERSION__?: string }).__APP_VERSION__ = "test";
		localStorage.clear();
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		localStorage.clear();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
		if (typeof previousAppVersion === "undefined") {
			delete (globalThis as typeof globalThis & { __APP_VERSION__?: unknown }).__APP_VERSION__;
		} else {
			(globalThis as typeof globalThis & { __APP_VERSION__?: unknown }).__APP_VERSION__ = previousAppVersion;
		}
	});

	function renderPanel(overrides: Partial<ComponentProps<typeof ProjectNavigationPanel>> = {}): void {
		act(() => {
			root.render(
				<ProjectNavigationPanel
					projects={PROJECTS}
					currentProjectId="project-1"
					removingProjectId={null}
					onSelectProject={() => {}}
					onRemoveProject={async () => true}
					onAddProject={() => {}}
					onCreateTask={() => {}}
					needsInputByProject={{}}
					errorByProject={{}}
					{...overrides}
				/>,
			);
		});
	}

	it("opens task creation from the button above the projects", () => {
		const onCreateTask = vi.fn();
		renderPanel({ onCreateTask });
		const button = container.querySelector<HTMLButtonElement>('[aria-label="Create task"]')!;
		expect(
			button.compareDocumentPosition(container.querySelector(".kb-project-row")!) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		expect(button.getAttribute("aria-keyshortcuts")).toBe("Alt+C");
		expect(button.querySelector("kbd")?.textContent).toBe("Alt+C");
		act(() => button.click());
		expect(onCreateTask).toHaveBeenCalledOnce();
	});

	it("renders the project list", () => {
		renderPanel();
		const projectRow = container.querySelector(".kb-project-row");
		expect(projectRow).toBeInstanceOf(HTMLElement);
		expect(projectRow?.textContent).toContain("Quarterdeck");
	});

	it("preserves the drag handle and row structure while organization is disabled", () => {
		const onSelectProject = vi.fn();
		renderPanel({ onSelectProject });
		const handle = container.querySelector<HTMLButtonElement>('[aria-label="Drag Quarterdeck"]')!;
		const select = container.querySelector<HTMLButtonElement>('[aria-label="Open Quarterdeck"]')!;
		const rowChildren = Array.from(handle.parentElement!.children);
		expect(handle.disabled).toBe(false);

		for (const overrides of [
			{ organizationDisabled: true },
			{ removingProjectId: "project-1" },
			{ organizationDisabled: false },
		]) {
			renderPanel({ onSelectProject, ...overrides });
			expect(container.querySelector('[aria-label="Drag Quarterdeck"]')).toBe(handle);
			expect(Array.from(handle.parentElement!.children)).toEqual(rowChildren);
			expect(handle.disabled).toBe(Boolean(overrides.organizationDisabled || overrides.removingProjectId));
			act(() => select.click());
		}
		expect(onSelectProject).toHaveBeenCalledTimes(3);
	});

	it("retains selectable unavailable projects and counts while disabling task creation", () => {
		const onCreateTask = vi.fn();
		const onSelectProject = vi.fn();
		renderPanel({
			onCreateTask,
			onSelectProject,
			projects: PROJECTS.map((project) => ({
				...project,
				availability: { status: "unavailable", reason: "missing" },
				taskCounts: { in_progress: 0, review: 4, trash: 0 },
			})),
		});
		expect(container.textContent).toContain("Folder unavailable");
		expect(container.querySelector('[title="Review"]')?.textContent).toBe("R|4");
		const create = container.querySelector<HTMLButtonElement>('[aria-label="Create task"]');
		expect(create?.disabled).toBe(true);
		act(() => create?.click());
		expect(onCreateTask).not.toHaveBeenCalled();
		act(() => container.querySelector<HTMLButtonElement>('[aria-label="Open Quarterdeck"]')?.click());
		expect(onSelectProject).toHaveBeenCalledWith("project-1");
	});

	it("shows unstarted tasks in the Review count without a Backlog category", () => {
		renderPanel({
			projects: PROJECTS.map((project) => ({
				...project,
				taskCounts: { in_progress: 1, review: 3, trash: 0 },
			})),
			needsInputByProject: { "project-1": 1 },
		});
		expect(container.querySelector('[title="Review"]')?.textContent).toBe("R|2");
		expect(container.querySelector('[title="Needs Input"]')?.textContent).toBe("NI|1");
		expect(container.querySelector('[title="Backlog"]')).toBeNull();
		expect(container.textContent).not.toMatch(/backlog/i);
	});

	it("wires exclusive Error and Needs Input pills through the flat project list", () => {
		renderPanel({
			currentProjectId: null,
			projects: PROJECTS.map((project) => ({
				...project,
				taskCounts: { in_progress: 1, review: 4, trash: 5 },
			})),
			needsInputByProject: { "project-1": 1 },
			errorByProject: { "project-1": 2, "other-project": 8 },
		});
		expect(container.querySelector('[title="In Progress"]')?.textContent).toBe("IP|1");
		expect(container.querySelector('[title="Review"]')?.textContent).toBe("R|1");
		expect(container.querySelector('[title="Needs Input"]')?.textContent).toBe("NI|1");
		const error = container.querySelector('[title="Error"]');
		expect(error?.textContent).toBe("Error|2");
		expect(error?.classList.contains("text-status-red")).toBe(true);
	});

	it("shows an Error-only row and clears its pill when the projection clears", () => {
		const projects = PROJECTS.map((project) => ({
			...project,
			taskCounts: { in_progress: 0, review: 2, trash: 0 },
		}));
		renderPanel({ projects, errorByProject: { "project-1": 2 } });
		expect(container.querySelector('[title="Error"]')?.textContent).toBe("Error|2");
		expect(container.querySelector('[title="Review"]')).toBeNull();
		expect(container.querySelector('[title="Needs Input"]')).toBeNull();
		renderPanel({ projects });
		expect(container.querySelector('[title="Error"]')).toBeNull();
		expect(container.querySelector('[title="Review"]')?.textContent).toBe("R|2");
	});

	it("keeps the active project selected when collapsed, summarizes activity, and reveals an explicit switch", () => {
		const onSelectProject = vi.fn();
		const organization = {
			id: "collapse-test",
			revision: 1,
			groups: [{ id: "work", name: "Work" }],
			membership: { "project-1": "work", "project-2": "work" },
			projectOrder: ["project-1", "project-2"],
		};
		const projects = [
			{ ...PROJECTS[0]!, taskCounts: { in_progress: 2, review: 3, trash: 0 } },
			{ ...PROJECTS[0]!, id: "project-2", name: "Tools", taskCounts: { in_progress: 1, review: 2, trash: 0 } },
		];
		const props = {
			organization,
			projects,
			onSelectProject,
			needsInputByProject: { "project-1": 1 },
			errorByProject: { "project-1": 1, "project-2": 1, "other-project": 9 },
		};
		renderPanel(props);
		const disclosure = container.querySelector<HTMLButtonElement>('[aria-label="Collapse Work"]');
		if (!disclosure) throw new Error("Missing group disclosure");
		act(() => disclosure.click());
		expect(onSelectProject).not.toHaveBeenCalled();
		expect(disclosure.getAttribute("aria-label")).toBe("Expand Work, contains current project");
		expect(container.querySelector("#project-group-work")?.hasAttribute("hidden")).toBe(true);
		expect(container.querySelector('[aria-label="3 tasks In Progress"]')).not.toBeNull();
		expect(container.querySelector('[aria-label="2 tasks Review"]')).not.toBeNull();
		expect(container.querySelector('[aria-label="2 tasks Error"]')?.textContent).toBe("Error 2");
		expect(container.querySelector('[aria-label="1 tasks Needs Input"]')).not.toBeNull();
		renderPanel({ ...props, currentProjectId: "project-2" });
		expect(container.querySelector("#project-group-work")?.hasAttribute("hidden")).toBe(false);
		expect(onSelectProject).not.toHaveBeenCalled();
	});

	it("keeps Error-only collapsed group activity visible and floors Review per project", () => {
		const organization = {
			id: "error-collapse-test",
			revision: 1,
			groups: [{ id: "work", name: "Work" }],
			membership: { "project-1": "work", "project-2": "work" },
			projectOrder: ["project-1", "project-2"],
		};
		const projects = [
			{ ...PROJECTS[0]!, taskCounts: { in_progress: 0, review: 1, trash: 0 } },
			{ ...PROJECTS[0]!, id: "project-2", name: "Tools", taskCounts: { in_progress: 0, review: 2, trash: 0 } },
		];
		const props = { organization, projects, errorByProject: { "project-1": 3, "project-2": 2 } };
		renderPanel(props);
		act(() => container.querySelector<HTMLButtonElement>('[aria-label="Collapse Work"]')!.click());
		expect(container.querySelector('[aria-label="5 tasks Error"]')?.textContent).toBe("Error 5");
		expect(container.querySelector('[aria-label$="tasks Review"]')).toBeNull();
		renderPanel({ ...props, errorByProject: { "project-1": 3 } });
		expect(container.querySelector('[aria-label="3 tasks Error"]')).not.toBeNull();
		expect(container.querySelector('[aria-label="2 tasks Review"]')).not.toBeNull();
	});

	it("fills its parent container without fixed width", () => {
		renderPanel();
		// The root element should be a flex column div, not a fixed-width aside
		const rootEl = container.firstElementChild;
		expect(rootEl).toBeInstanceOf(HTMLElement);
		expect(rootEl?.tagName).toBe("DIV");
		// No inline width style — fills parent via flex-1
		expect((rootEl as HTMLElement).style.width).toBe("");
	});

	it("renders the project and group creation menu", () => {
		renderPanel();
		const addButton = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("aria-label") === "Add project or group",
		);
		expect(addButton).toBeInstanceOf(HTMLButtonElement);
	});

	it("renders the beta notice with report issue link", () => {
		renderPanel();
		expect(container.textContent).toContain("Quarterdeck is in beta");
		const link = container.querySelector('a[href*="github.com"]');
		expect(link).toBeInstanceOf(HTMLAnchorElement);
		expect(link?.textContent).toContain("Report issue");
		expect(link?.getAttribute("target")).toBe("_blank");
	});
});
