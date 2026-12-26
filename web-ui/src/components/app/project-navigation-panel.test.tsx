import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ProjectNavigationPanel } from "@/components/app/project-navigation-panel";
import type { RuntimeProjectSummary } from "@/runtime/types";
import { installTestClassicStyle } from "@/test-utils/classic-style";
import { setCardListDisplay } from "@/theme/card-list-display";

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

	it("shows Classic path and badge rows without changing the saved modern placement", ({ onTestFinished }) => {
		const style = installTestClassicStyle();
		onTestFinished(style.dispose);
		const project = { ...PROJECTS[0]!, taskCounts: { in_progress: 1, review: 6, trash: 0 } };
		renderPanel({
			projects: [project],
			needsInputByProject: { [project.id]: 1 },
			errorByProject: { [project.id]: 1 },
		});
		const button = container.querySelector<HTMLButtonElement>(`[data-project-id="${project.id}"]`)!;
		const path = button.querySelector(".kb-project-row-path")!;
		const group = button.querySelector("[role=group]")!;
		expect(path.textContent).toBe(project.path);
		expect(path.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect([...group.children].map((badge) => badge.textContent)).toEqual(["IP|1", "R|4", "Error|1", "NI|1"]);
		act(() => {
			setCardListDisplay("keepSeenProjectReviewIcon", false);
			setCardListDisplay("showNewResultNotifications", false);
		});
		expect(group.querySelector('[aria-label="4 ready for review"]')?.textContent).toBe("R|4");
		act(() => setCardListDisplay("showStatusIcons", false));
		expect(group.classList.contains("sr-only")).toBe(true);
		expect(group.getAttribute("aria-label")).toContain("4 ready for review");
		act(() => {
			setCardListDisplay("showStatusIcons", true);
			style.set(false);
		});
		expect(button.querySelector(".kb-project-row-path")).toBeNull();
		expect(button.querySelector(".kb-classic-project-badge")).toBeNull();
		expect(button.querySelector("[role=group]")?.parentElement).toBe(button);
	});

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

	it("gives every project the same rounded tile and keeps the selected row’s current-page state", () => {
		const secondProject = { ...PROJECTS[0]!, id: "project-2", name: "Another project", path: "/tmp/another" };
		const projects = [PROJECTS[0]!, secondProject];
		renderPanel({ projects });
		const rows = container.querySelectorAll(".kb-project-row");
		expect(rows).toHaveLength(2);
		for (const row of rows) {
			expect(row.classList.contains("rounded-[7px]")).toBe(true);
			expect(row.classList.contains("bg-white/[0.025]")).toBe(false);
			expect(row.parentElement?.classList.contains("mb-[3px]")).toBe(true);
		}
		renderPanel({ projects, currentProjectId: secondProject.id });
		const selected = container.querySelector('[aria-current="page"]');
		expect(selected?.getAttribute("aria-label")).toBe("Open Another project");
		expect(selected?.textContent).toContain(secondProject.path);
		expect(selected?.parentElement?.classList.contains("kb-project-row-selected")).toBe(true);
		expect(selected?.parentElement?.classList.contains("kb-selection-marker")).toBe(true);
	});

	it("hides the project path line without hiding the full location or unavailable warning", () => {
		const project: RuntimeProjectSummary = {
			...PROJECTS[0]!,
			path: "/Users/test/work/storefront-platform",
			availability: { status: "unavailable", reason: "missing" },
		};
		renderPanel({ projects: [project] });
		const row = container.querySelector('[aria-label="Open Quarterdeck"]');

		expect(row?.textContent).not.toContain("~/work/storefront-platform");
		expect(row?.textContent).toContain("Folder unavailable");
		expect(row?.getAttribute("title")).toContain(project.path);
		const descriptions = row
			?.getAttribute("aria-describedby")
			?.split(" ")
			.map((id) => document.getElementById(id));
		expect(descriptions?.map((description) => description?.textContent)).toEqual(
			expect.arrayContaining([project.path, "Folder unavailable"]),
		);
		act(() => {
			setCardListDisplay("showProjectLocation", true);
		});
		expect(row?.textContent).toContain("~/work/storefront-platform");
	});

	it("moves the same activity chips below the project location or directly below the name", () => {
		const first = PROJECTS[0]!;
		const name = "Storefront Platform and Shared Checkout Services";
		renderPanel({
			projects: [
				{ ...first, name, taskCounts: { ...first.taskCounts, in_progress: 2, review: 1 } },
				{ ...first, id: "project-2", name: "Quiet project" },
			],
		});
		const row = container.querySelector(`[aria-label="Open ${name}"]`)!;
		const label = row.firstElementChild?.firstElementChild;
		const getActivity = () => row.querySelector('[role="group"]');
		expect(getActivity()?.parentElement).toBe(row);
		act(() => {
			setCardListDisplay("projectActivityPlacement", "below");
			setCardListDisplay("showProjectLocation", true);
		});
		const activity = getActivity();
		expect(activity?.parentElement).toBe(label?.parentElement);
		expect(activity?.previousElementSibling?.textContent).toBe(first.path);
		expect(activity?.querySelector('[aria-label="2 in progress"][title="2 in progress"]')?.textContent).toBe("2");
		expect(row.closest(".kb-project-row")?.classList.contains("kb-project-row-selected")).toBe(true);
		const quiet = container.querySelector('[aria-label="Open Quiet project"]')!;
		expect(quiet.querySelector('[role="group"]')?.hasAttribute("hidden")).toBe(true);
		act(() => {
			setCardListDisplay("showProjectLocation", false);
		});
		expect(getActivity()?.previousElementSibling).toBe(label);
	});

	it("keeps compact row counts in place when the project controls receive focus or open a menu", () => {
		const project = { ...PROJECTS[0]!, taskCounts: { in_progress: 3, review: 4, trash: 0 } };
		renderPanel({
			projects: [project],
			needsInputByProject: { [project.id]: 1 },
			errorByProject: { [project.id]: 1 },
		});
		const select = container.querySelector<HTMLButtonElement>('[aria-label="Open Quarterdeck"]')!;
		const grip = container.querySelector<HTMLButtonElement>('[aria-label="Drag Quarterdeck"]')!;
		const actions = container.querySelector<HTMLButtonElement>('[aria-label="Actions for Quarterdeck"]')!;
		const activity = select.querySelector('[role="group"]')!;
		const restingLayout = select.className;
		expect(restingLayout).not.toContain("sr-only");
		expect(activity.getAttribute("aria-label")).toBe(
			"3 in progress, 1 needs input, 1 failed, 0 unread of 2 ready for review",
		);
		act(() => grip.focus());
		expect(document.activeElement).toBe(grip);
		act(() => {
			actions.focus();
			actions.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(actions.getAttribute("aria-expanded")).toBe("true");
		expect(document.querySelector('[role="menu"]')).not.toBeNull();
		expect(select.className).toBe(restingLayout);
		expect(select.querySelector('[role="group"]')).toBe(activity);
		expect(activity.hasAttribute("hidden")).toBe(false);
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
		expect(container.querySelector('[title$="in Review"]')).toBeNull();
		const create = container.querySelector<HTMLButtonElement>('[aria-label="Create task"]');
		expect(create?.disabled).toBe(true);
		act(() => create?.click());
		expect(onCreateTask).not.toHaveBeenCalled();
		act(() => container.querySelector<HTMLButtonElement>('[aria-label="Open Quarterdeck"]')?.click());
		expect(onSelectProject).toHaveBeenCalledWith("project-1");
	});

	it("shows unread review attention before a board snapshot and respects both icon settings", () => {
		const unreadReviewsByProject = new Map([["project-1", new Map([["task-a", 10]])]]);
		renderPanel({ unreadReviewsByProject, needsInputByProject: { "project-1": 1 } });
		const eye = () => container.querySelector('[aria-label="1 unread of 1 ready for review"] .lucide-eye');
		expect(eye()).not.toBeNull();
		expect(eye()?.closest("[title]")?.textContent).toBe("1");
		act(() => {
			setCardListDisplay("showNewResultNotifications", false);
		});
		expect(eye()).toBeNull();
		expect(container.querySelector('[title="1 needs input"]')).not.toBeNull();
		act(() => {
			setCardListDisplay("showNewResultNotifications", true);
			setCardListDisplay("showStatusIcons", false);
		});
		expect(eye()).toBeNull();
		act(() => {
			setCardListDisplay("showStatusIcons", true);
		});
		renderPanel({ unreadReviewsByProject: new Map() });
		expect(eye()).toBeNull();
	});

	it("keeps a project row's review total when some results are unread", () => {
		const project = { ...PROJECTS[0]!, taskCounts: { in_progress: 0, review: 4, trash: 0 } };
		const unreadReviews = new Map([
			["task-a", 10],
			["task-b", 11],
		]);
		renderPanel({
			projects: [project],
			needsInputByProject: { [project.id]: 1 },
			unreadReviewsByProject: new Map([[project.id, unreadReviews]]),
		});
		const row = container.querySelector('[aria-label="Open Quarterdeck"]');
		const eye = row?.querySelector('[title="2 unread of 3 ready for review"]');
		expect(eye?.textContent).toBe("3");
		expect(eye?.classList.contains("text-readable-status-green")).toBe(true);
	});

	it("can hide viewed reviews without hiding needs-input", () => {
		setCardListDisplay("keepSeenProjectReviewIcon", false);
		renderPanel({
			projects: PROJECTS.map((project) => ({
				...project,
				taskCounts: { in_progress: 1, review: 3, trash: 0 },
			})),
			needsInputByProject: { "project-1": 1 },
		});
		expect(container.querySelector('[title$="in Review"], [data-task-status="review"]')).toBeNull();
		expect(container.querySelector('[title="1 needs input"]')?.textContent).toBe("1");
		expect(container.querySelector('[title="Backlog"]')).toBeNull();
		expect(container.textContent).not.toMatch(/backlog/i);
	});

	it("shows exclusive activity counts and describes them to keyboard users through the flat project list", () => {
		renderPanel({
			currentProjectId: null,
			projects: PROJECTS.map((project) => ({
				...project,
				taskCounts: { in_progress: 1, review: 4, trash: 5 },
			})),
			needsInputByProject: { "project-1": 1 },
			errorByProject: { "project-1": 2, "other-project": 8 },
		});
		expect(container.querySelector('[title="1 in progress"]')?.textContent).toBe("1");
		expect(container.querySelector('[title="1 in Review"]')).toBeNull();
		expect(container.querySelector('[title="1 needs input"]')?.textContent).toBe("1");
		const error = container.querySelector('[title="2 failed"]');
		expect(error?.textContent).toBe("2");
		expect(error?.getAttribute("aria-label")).toBe("2 failed");
		const statusIcon = error?.querySelector('[data-task-status="failed"]');
		expect(statusIcon?.classList.contains("text-status-red")).toBe(true);
		expect(statusIcon?.getAttribute("aria-label")).toBe("2 failed");
		const row = container.querySelector('[aria-label="Open Quarterdeck"]');
		const [activityDescription] = row?.getAttribute("aria-describedby")?.split(" ") ?? [];
		expect(document.getElementById(activityDescription ?? "")?.getAttribute("aria-label")).toBe(
			"1 in progress, 1 needs input, 2 failed, 0 unread of 1 ready for review",
		);
		act(() => {
			setCardListDisplay("showStatusIcons", false);
		});
		const description = document.getElementById(activityDescription ?? "");
		expect(description?.getAttribute("aria-label")).toBe(
			"1 in progress, 1 needs input, 2 failed, 0 unread of 1 ready for review",
		);
		expect(description?.querySelector("svg")).toBeNull();
	});

	it("shows an failed-only row and clears its count when the projection clears", () => {
		const projects = PROJECTS.map((project) => ({
			...project,
			taskCounts: { in_progress: 0, review: 2, trash: 0 },
		}));
		renderPanel({ projects, errorByProject: { "project-1": 2 } });
		expect(container.querySelector('[title="2 failed"]')?.textContent).toBe("2");
		expect(container.querySelector('[title$="in Review"]')).toBeNull();
		expect(container.querySelector('[title$="input"]')).toBeNull();
		renderPanel({ projects });
		expect(container.querySelector('[title="2 failed"], [title$="in Review"]')).toBeNull();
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
		const activity = document.getElementById(disclosure.getAttribute("aria-describedby") ?? "");
		expect(activity?.parentElement).toBe(disclosure.parentElement);
		expect(activity?.classList.contains("kb-project-section-activity-beside")).toBe(true);
		const actionGroup = disclosure.parentElement?.querySelector(".kb-project-section-actions");
		expect(actionGroup?.classList.contains("absolute")).toBe(true);
		expect(actionGroup?.querySelectorAll("button")).toHaveLength(2);
		act(() => {
			setCardListDisplay("projectActivityPlacement", "below");
		});
		expect(disclosure.parentElement?.classList.contains("flex-col")).toBe(true);
		expect(activity?.classList.contains("kb-project-section-activity-beside")).toBe(false);
		expect(disclosure.nextElementSibling).toBe(activity);
		expect(activity?.querySelector('[aria-label="3 in progress"] [data-task-status="running"]')).not.toBeNull();
		expect(activity?.querySelector('[aria-label="0 unread of 2 ready for review"]')?.textContent).toBe("2");
		expect(activity?.querySelector('[aria-label="2 failed"]')?.textContent).toBe("2");
		expect(activity?.querySelector('[aria-label="1 needs input"] [data-task-status="needs_input"]')).not.toBeNull();
		act(() => setCardListDisplay("keepSeenProjectReviewIcon", false));
		expect(activity?.querySelector('[aria-label="0 unread of 2 ready for review"]')).toBeNull();
		expect(activity?.querySelector('[aria-label="2 failed"]')?.textContent).toBe("2");
		renderPanel({ ...props, unreadReviewsByProject: new Map([["project-2", new Map([["task-a", 10]])]]) });
		expect(activity?.querySelector('[aria-label="1 unread of 2 ready for review"] .lucide-eye')).not.toBeNull();
		expect(activity?.querySelector('[aria-label="1 unread of 2 ready for review"]')?.textContent).toBe("2");
		renderPanel({ ...props, currentProjectId: "project-2" });
		expect(container.querySelector("#project-group-work")?.hasAttribute("hidden")).toBe(false);
		expect(onSelectProject).not.toHaveBeenCalled();
	});

	it("keeps failed-only collapsed group activity visible", () => {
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
		expect(container.querySelector('[aria-label="5 failed"]')?.textContent).toBe("5");
		expect(container.querySelector('[aria-label$="in Review"]')).toBeNull();
		renderPanel({ ...props, errorByProject: { "project-1": 3 } });
		expect(container.querySelector('[aria-label="3 failed"]')).not.toBeNull();
		expect(container.querySelector('[aria-label="2 in Review"]')).toBeNull();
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

	it("keeps tips out of the list until opened and exposes the beta link independently", async () => {
		renderPanel();
		const footer = container.querySelector("footer");
		const tips = footer?.querySelector("button");
		const link = footer?.querySelector('a[href="https://github.com/dankhole/quarterdeck/issues"]');
		expect(tips?.textContent).toBe("Tips & shortcuts");
		expect(tips?.getAttribute("aria-expanded")).toBe("false");
		expect(link?.textContent).toBe("Beta · Report issue");
		expect(link?.getAttribute("target")).toBe("_blank");
		expect(document.querySelector('[aria-label="Tips and shortcuts"]')).toBeNull();
		await act(async () => tips?.click());
		const content = document.querySelector('[aria-label="Tips and shortcuts"]');
		expect(content?.getAttribute("role")).toBe("dialog");
		expect(content?.textContent).toContain("Getting started");
		expect(content?.textContent).toContain("Keyboard shortcuts");
		await act(async () => content?.querySelector("button")?.click());
		expect(content?.textContent).not.toContain("Run in parallel");
		expect(content?.textContent).toContain("Keyboard shortcuts");
	});
});
