import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clearCachedFileEditorTabs,
	getCachedFileEditorTabs,
	getFileEditorDrafts,
	registerFileEditorScope,
	setCachedFileEditorTabs,
} from "@/hooks/git/file-editor-cache";
import { createFileEditorTab } from "@/hooks/git/file-editor-workspace";
import { buildProjectPathname } from "@/utils/app-utils";
import { type UseProjectNavigationResult, useProjectNavigation } from "./use-project-navigation";

const remove = vi.hoisted(() => vi.fn());
const add = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ projects: { remove: { mutate: remove }, add: { mutate: add } } }),
}));
vi.mock("@/components/app-toaster", () => ({ notifyError: vi.fn(), showAppToast: vi.fn() }));
vi.mock("@/runtime/use-runtime-state-stream", () => ({
	useRuntimeStateStream: () => ({
		currentProjectId: "p1",
		projects: [
			{
				id: "p1",
				path: "/tmp/project",
				name: "project",
				boardRevision: 1,
				taskCounts: { in_progress: 0, review: 0, trash: 0 },
			},
			{
				id: "p2",
				path: "/tmp/second",
				name: "second",
				boardRevision: 1,
				taskCounts: { in_progress: 0, review: 0, trash: 0 },
			},
		],
		projectState: null,
		projectMetadata: null,
		notificationProjects: {},
		latestTaskReadyForReview: null,
		latestTaskTitleUpdate: null,
		latestTaskBaseRefUpdate: null,
		streamError: null,
		isRuntimeDisconnected: false,
		hasReceivedSnapshot: true,
	}),
}));

afterEach(() => {
	clearCachedFileEditorTabs();
	vi.clearAllMocks();
});

describe("project navigation intent", () => {
	it("resolves an obsolete startup URL to the runtime-selected project without starting an explicit switch", async () => {
		const previousUrl = window.location.href;
		window.history.replaceState({}, "", buildProjectPathname("removed"));
		const onProjectSwitchStart = vi.fn();
		const cancelTaskNavigation = vi.fn();
		const snapshots: UseProjectNavigationResult[] = [];
		function Harness() {
			snapshots.push(useProjectNavigation({ onProjectSwitchStart, cancelTaskNavigation }));
			return null;
		}
		const root = createRoot(document.createElement("div"));
		try {
			await act(async () => root.render(<Harness />));
			expect(snapshots[0]).toMatchObject({
				requestedProjectId: "removed",
				navigationCurrentProjectId: "p1",
				projectSwitch: null,
			});
			expect(snapshots.at(-1)).toMatchObject({
				requestedProjectId: "p1",
				navigationCurrentProjectId: "p1",
				projectSwitch: null,
			});
			expect(onProjectSwitchStart).not.toHaveBeenCalled();
			expect(cancelTaskNavigation).not.toHaveBeenCalled();
		} finally {
			await act(async () => root.unmount());
			window.history.replaceState({}, "", previousUrl);
		}
	});

	it("cancels pending navigation without resetting the surface on Back within the startup project", async () => {
		const previousUrl = window.location.href;
		window.history.replaceState({}, "", "/");
		const onProjectSwitchStart = vi.fn();
		const cancelTaskNavigation = vi.fn();
		const snapshots: UseProjectNavigationResult[] = [];
		function Harness() {
			snapshots.push(useProjectNavigation({ onProjectSwitchStart, cancelTaskNavigation }));
			return null;
		}
		const root = createRoot(document.createElement("div"));
		try {
			await act(async () => root.render(<Harness />));
			expect(snapshots.at(-1)).toMatchObject({ requestedProjectId: null, navigationCurrentProjectId: "p1" });
			const path = buildProjectPathname("p1");
			window.history.replaceState({}, "", `${path}?task=task-1`);
			window.history.replaceState({}, "", path);
			act(() => window.dispatchEvent(new PopStateEvent("popstate")));
			expect(cancelTaskNavigation).toHaveBeenCalledOnce();
			expect(onProjectSwitchStart).not.toHaveBeenCalled();
			expect(snapshots.at(-1)?.projectSwitch).toBeNull();
		} finally {
			await act(async () => root.unmount());
			window.history.replaceState({}, "", previousUrl);
		}
	});

	it("cancels a queued task on manual project navigation but not its own project switch", async () => {
		const previousUrl = window.location.href;
		const onProjectSwitchStart = vi.fn();
		const cancelTaskNavigation = vi.fn();
		let navigation: UseProjectNavigationResult | undefined;
		function Harness() {
			navigation = useProjectNavigation({ onProjectSwitchStart, cancelTaskNavigation });
			return null;
		}
		const root = createRoot(document.createElement("div"));
		try {
			await act(async () => root.render(<Harness />));
			act(() =>
				navigation?.loadTaskDestinationProject(
					{
						target: { projectId: "p2", taskId: "one", taskCreatedAt: 1 },
						source: "all-tasks",
						sidebar: "all_tasks",
					},
					"p2",
				),
			);
			expect(onProjectSwitchStart).toHaveBeenCalledExactlyOnceWith("p2");
			expect(navigation?.projectSwitch).toEqual({ projectId: "p2", kind: "task-destination" });
			expect(cancelTaskNavigation).not.toHaveBeenCalled();
			act(() => navigation?.handleSelectProject("p2"));
			expect(cancelTaskNavigation).toHaveBeenCalledOnce();
			expect(onProjectSwitchStart).toHaveBeenCalledOnce();
			expect(navigation?.projectSwitch).toEqual({ projectId: "p2", kind: "workspace" });
			act(() => window.dispatchEvent(new PopStateEvent("popstate")));
			expect(cancelTaskNavigation).toHaveBeenCalledTimes(2);
		} finally {
			await act(async () => root.unmount());
			window.history.replaceState({}, "", previousUrl);
		}
	});
	it("returns from a task load only while that load owns the requested project", async () => {
		const previousUrl = window.location.href;
		window.history.replaceState({}, "", buildProjectPathname("p1"));
		const startSwitch = vi.fn();
		const request = {
			target: { projectId: "p2", taskId: "one", taskCreatedAt: 1 },
			source: "all-tasks",
			sidebar: "all_tasks",
		} as const;
		let navigation: UseProjectNavigationResult | undefined;
		function Harness() {
			navigation = useProjectNavigation({ onProjectSwitchStart: startSwitch });
			return null;
		}
		const root = createRoot(document.createElement("div"));
		try {
			await act(async () => root.render(<Harness />));
			act(() => navigation?.loadTaskDestinationProject(request, "p2"));
			act(() => navigation?.returnFromTaskDestinationProject(request, "p1"));
			expect(navigation?.navigationCurrentProjectId).toBe("p1");
			expect(startSwitch.mock.calls).toEqual([["p2"], ["p1"]]);

			act(() => navigation?.handleSelectProject("p2"));
			act(() => navigation?.returnFromTaskDestinationProject(request, "p1"));
			expect(navigation?.navigationCurrentProjectId).toBe("p2");
			expect(startSwitch).toHaveBeenCalledTimes(3);
		} finally {
			await act(async () => root.unmount());
			window.history.replaceState({}, "", previousUrl);
		}
	});
});

describe("project removal editor protection", () => {
	it.each([true, false])(
		"uses authoritative project registration and rechecks draft safety before SPA navigation (%s)",
		async (navigationAllowed) => {
			const project = { id: "p2", path: "/private/tmp/second", name: "second" };
			add.mockResolvedValue({ ok: true, project });
			const guard = vi.fn().mockReturnValueOnce(true).mockReturnValue(navigationAllowed);
			const switchProject = vi.fn();
			let navigation: UseProjectNavigationResult | null = null;
			function Harness() {
				navigation = useProjectNavigation({ onProjectSwitchStart: switchProject });
				return null;
			}
			const container = document.createElement("div");
			const root = createRoot(container);
			try {
				await act(async () => {
					root.render(<Harness />);
				});
				await act(async () => {
					if (!navigation) throw new Error("No navigation");
					await navigation.handleOpenProjectByPath(project.path, guard);
				});
				expect(add).toHaveBeenCalledExactlyOnceWith({
					path: project.path,
					initializeGit: false,
					folderOnly: undefined,
					groupId: undefined,
				});
				expect(guard).toHaveBeenCalledTimes(2);
				expect(switchProject).toHaveBeenCalledTimes(navigationAllowed ? 1 : 0);
			} finally {
				await act(async () => root.unmount());
			}
		},
	);
	it.each(["dirty", "clean", "failed"] as const)("handles %s hidden tabs before project removal", async (mode) => {
		registerFileEditorScope("hidden", { projectId: "p1", taskId: null, rootPath: "/tmp/project" });
		const tab = createFileEditorTab("app.ts", {
			content: "saved",
			contentHash: "hash",
			language: "typescript",
			binary: false,
			truncated: false,
			size: 5,
		});
		setCachedFileEditorTabs("hidden", [{ ...tab, value: mode === "dirty" ? "draft" : tab.value }]);
		remove.mockResolvedValue({ ok: mode !== "failed", error: "Could not remove" });
		let navigation: UseProjectNavigationResult | null = null;
		function Harness() {
			navigation = useProjectNavigation({ onProjectSwitchStart: () => {} });
			return null;
		}
		const container = document.createElement("div");
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(<Harness />);
			});
			await act(async () => {
				if (!navigation) throw new Error("No navigation");
				await navigation.handleRemoveProject("p1");
			});
			if (mode === "dirty") {
				expect(remove).not.toHaveBeenCalled();
				expect(getFileEditorDrafts()[0]?.tab.value).toBe("draft");
			} else {
				expect(remove).toHaveBeenCalledWith({ projectId: "p1" });
				expect(getCachedFileEditorTabs("hidden")).toHaveLength(mode === "clean" ? 0 : 1);
			}
		} finally {
			await act(async () => root.unmount());
		}
	});
});
