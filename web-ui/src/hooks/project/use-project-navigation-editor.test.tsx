import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notifyError } from "@/components/app-toaster";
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
const pickDirectory = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		projects: { remove: { mutate: remove }, add: { mutate: add }, pickDirectory: { mutate: pickDirectory } },
	}),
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

describe("pending project registration", () => {
	let navigation: UseProjectNavigationResult;
	const switchProject = vi.fn();
	const cancelTaskNavigation = vi.fn();
	beforeEach(() => {
		const root = createRoot(document.createElement("div"));
		function Harness() {
			navigation = useProjectNavigation({ onProjectSwitchStart: switchProject, cancelTaskNavigation });
			return null;
		}
		act(() => root.render(<Harness />));
		return () => {
			act(() => root.unmount());
		};
	});

	function deferAdd(response: unknown, start: () => Promise<void>) {
		let resolve!: () => void;
		const pending = new Promise<void>((done) => {
			resolve = done;
		});
		add.mockImplementationOnce(async () => {
			await pending;
			if (response instanceof Error) throw response;
			return response;
		});
		let done!: Promise<void>;
		act(() => {
			done = start();
		});
		return () =>
			act(async () => {
				resolve();
				await done;
			});
	}

	function register(path: string, response: unknown) {
		return deferAdd(response, () => navigation.handleOpenProjectByPath(path, () => true));
	}

	async function promptForGit(canNavigate = () => true) {
		add.mockResolvedValueOnce({ ok: false, requiresGitInitialization: true });
		await act(async () => navigation.handleOpenProjectByPath("/tmp/git", canNavigate));
		expect(navigation.pendingGitInitializationPath).toBe("/tmp/git");
	}

	it("abandons a Git prompt if the original launch is unsafe at confirmation", async () => {
		const guard = vi.fn(() => true);
		await promptForGit(guard);
		guard.mockReturnValue(false);
		await act(async () => navigation.handleConfirmInitializeGitProject());
		expect(navigation.pendingGitInitializationPath).toBeNull();
		expect(add).toHaveBeenCalledOnce();
		expect(switchProject).not.toHaveBeenCalled();
	});

	it.each([true, false])("rechecks the original launch after confirmation (folder only: %s)", async (folderOnly) => {
		const guard = vi.fn(() => true);
		await promptForGit(guard);
		const complete = deferAdd({ ok: true, project: { id: "git" } }, () =>
			navigation.handleConfirmInitializeGitProject(folderOnly),
		);
		expect(add).toHaveBeenLastCalledWith(expect.objectContaining({ initializeGit: !folderOnly, folderOnly }));
		guard.mockReturnValue(false);
		await complete();
		expect(navigation.pendingGitInitializationPath).toBeNull();
		expect(switchProject).not.toHaveBeenCalled();
	});

	it("cannot revive a superseded prompt or let its confirmation displace a newer launch", async () => {
		await promptForGit();
		const staleConfirm = navigation.handleConfirmInitializeGitProject;
		const newer = register("/tmp/newer", { ok: true, project: { id: "newer" } });
		expect(navigation.pendingGitInitializationPath).toBeNull();
		await act(async () => staleConfirm());
		expect(add).toHaveBeenCalledTimes(2);
		await newer();
		expect(switchProject).toHaveBeenCalledExactlyOnceWith("newer");
	});

	it("cancels in-flight confirmation without reviving its prompt when a task opens", async () => {
		await promptForGit();
		const complete = deferAdd({ ok: true, project: { id: "git" } }, () =>
			navigation.handleConfirmInitializeGitProject(),
		);
		act(() => navigation.cancelPendingProjectOpen());
		expect(navigation.pendingGitInitializationPath).toBeNull();
		await complete();
		expect(switchProject).not.toHaveBeenCalled();
	});

	it("keeps the manual path dialog and group when a stale registration finishes", async () => {
		pickDirectory.mockResolvedValueOnce({ ok: false, reason: "native_ui_unavailable" });
		await act(async () => navigation.handleAddProject("group"));
		const complete = deferAdd({ ok: true, project: { id: "manual" } }, () =>
			navigation.handleConfirmManualProjectPath("/tmp/manual"),
		);
		const newer = register("/tmp/newer", { ok: false, error: "refused" });
		await complete();
		await newer();
		expect(navigation.isManualProjectPathDialogOpen).toBe(true);
		expect(switchProject).not.toHaveBeenCalled();
		add.mockResolvedValueOnce({ ok: true, project: { id: "manual" } });
		await act(async () => navigation.handleConfirmManualProjectPath("/tmp/manual"));
		expect(add).toHaveBeenLastCalledWith(expect.objectContaining({ groupId: "group" }));
		expect(navigation.isManualProjectPathDialogOpen).toBe(false);
		expect(switchProject).toHaveBeenCalledExactlyOnceWith("manual");
	});

	it.each([true, false])("only navigates to the last launch (older resolves first: %s)", async (olderFirst) => {
		const older = register("/tmp/older", { ok: true, project: { id: "older" } });
		const newer = register("/tmp/newer", { ok: true, project: { id: "newer" } });
		if (olderFirst) {
			await older();
			expect(switchProject).not.toHaveBeenCalled();
		}
		await newer();
		if (!olderFirst) await older();
		expect(switchProject).toHaveBeenCalledExactlyOnceWith("newer");
		expect(cancelTaskNavigation).toHaveBeenCalledOnce();
		expect(navigation.navigationCurrentProjectId).toBe("newer");
	});

	it("does not let a delayed directory picker supersede a newer launch", async () => {
		pickDirectory.mockResolvedValueOnce({ ok: true, path: "/tmp/picked" });
		const picked = navigation.handleAddProject("group");
		const newer = register("/tmp/newer", { ok: true, project: { id: "newer" } });
		await picked;
		await newer();
		expect(add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: "/tmp/newer", groupId: undefined }));
		expect(switchProject).toHaveBeenCalledExactlyOnceWith("newer");
	});

	it.each(["p1", "p2"])("respects an explicit selection of %s, including reselection", async (projectId) => {
		const complete = register("/tmp/older", { ok: true, project: { id: "older" } });
		act(() => navigation.handleSelectProject(projectId));
		await complete();
		expect(cancelTaskNavigation).toHaveBeenCalledOnce();
		expect(navigation.navigationCurrentProjectId).toBe(projectId);
	});

	it("ignores a Git prompt and an error that resolve while the latest launch is pending", async () => {
		const prompt = register("/tmp/prompt", { ok: false, requiresGitInitialization: true });
		const failure = register("/tmp/failure", new Error("superseded"));
		const current = register("/tmp/current", new Error("current"));
		await prompt();
		await failure();
		expect(navigation.pendingGitInitializationPath).toBeNull();
		expect(notifyError).not.toHaveBeenCalled();
		await current();
		expect(notifyError).toHaveBeenCalledExactlyOnceWith("current");
	});

	it.each([
		{ ok: true, project: { id: "older" } },
		{ ok: false, requiresGitInitialization: true },
		{ ok: false, error: "refused" },
		new Error("transport"),
	])("does not replace the newer Git prompt or report stale errors (%j)", async (response) => {
		const older = register("/tmp/older", response);
		const newer = register("/tmp/newer", { ok: false, requiresGitInitialization: true });
		await newer();
		await older();
		expect(navigation.pendingGitInitializationPath).toBe("/tmp/newer");
		expect(notifyError).not.toHaveBeenCalled();
		expect(switchProject).not.toHaveBeenCalled();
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
