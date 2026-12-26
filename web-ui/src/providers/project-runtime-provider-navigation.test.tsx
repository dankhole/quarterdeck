import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProjectSwitchCleanup } from "@/hooks/project/use-project-switch-cleanup";
import {
	type ProjectRuntimeContextValue,
	ProjectRuntimeProvider,
	useProjectRuntimeContext,
} from "@/providers/project-runtime-provider";
import { invalidateRuntimeConfig } from "@/runtime/runtime-config-invalidation";
import { fetchRuntimeConfig } from "@/runtime/runtime-config-query";
import type { RuntimeConfigResponse } from "@/runtime/types";
import { resetProjectMetadataStore, setProjectPath } from "@/stores/project-metadata-store";
import { createTestRuntimeConfigResponse } from "@/test-utils/runtime-config-factory";

vi.mock("@/runtime/runtime-config-query", () => ({ fetchRuntimeConfig: vi.fn(), saveRuntimeConfig: vi.fn() }));
vi.mock("@/hooks/project", () => ({
	useQuarterdeckAccessGate: () => ({ isBlocked: false }),
	useStartupOnboarding: () => ({ isStartupOnboardingDialogOpen: false }),
}));
vi.mock("@/terminal/terminal-pool", () => ({
	releaseAll: vi.fn(),
	reconnectTaskTerminalForProject: vi.fn(),
	disposeAllDedicatedTerminalsForProject: vi.fn(),
}));

const read = vi.mocked(fetchRuntimeConfig);
const noop = () => {};

function holdRead() {
	let finish!: (config: RuntimeConfigResponse) => void;
	read.mockReturnValueOnce(
		new Promise((resolve) => {
			finish = resolve;
		}),
	);
	return finish;
}

describe("project config during navigation", () => {
	let root: Root;
	let latest: ProjectRuntimeContextValue;

	function Workspace({ current, target, path }: { current: string; target: string; path: string | null }) {
		const value = useProjectRuntimeContext();
		useProjectSwitchCleanup({
			currentProjectId: current,
			navigationCurrentProjectId: target,
			requestedSwitchProjectId: target,
			isProjectSwitching: current !== target,
			projectPath: path,
			resetTaskEditorWorkflow: noop,
			setIsClearTrashDialogOpen: noop,
			resetGitActionState: noop,
			resetProjectNavigationState: noop,
			resetTerminalPanelsState: noop,
			resetProjectSyncState: noop,
		});
		// Project sync installs the path after the navigation layout effect owns the scope.
		useEffect(() => {
			if (path) setProjectPath(target, path);
		}, [target, path]);
		useEffect(() => {
			latest = value;
		}, [value]);
		return null;
	}

	async function render(current: string, target: string, path: string | null = null) {
		await act(async () => {
			root.render(
				<ProjectRuntimeProvider currentProjectId={current} navigationCurrentProjectId={target}>
					<Workspace current={current} target={target} path={path} />
				</ProjectRuntimeProvider>,
			);
		});
	}

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		resetProjectMetadataStore();
		root = createRoot(document.createElement("div"));
		read.mockReset().mockImplementation(async (id) => createTestRuntimeConfigResponse({ projectConfigPath: id }));
	});

	afterEach(() => {
		act(() => root.unmount());
		resetProjectMetadataStore();
		vi.unstubAllGlobals();
	});

	it("reads once per hydrated destination, including a return, and skips cancelled and pathless scopes", async () => {
		await render("a", "a", "/a");
		expect(read).toHaveBeenCalledExactlyOnceWith("a");
		await render("a", "cancelled");
		await render("a", "b");
		await render("b", "b");
		await act(async () => invalidateRuntimeConfig());
		expect(read).toHaveBeenCalledOnce();
		expect(latest.runtimeProjectConfig).toBeNull();
		expect(latest.isRuntimeProjectConfigLoading).toBe(true);
		await render("b", "b", "/b");
		expect(latest.runtimeProjectConfig?.projectConfigPath).toBe("b");
		expect(latest.settingsRuntimeProjectConfig).toBe(latest.runtimeProjectConfig);
		await render("b", "a");
		await render("a", "a", "/a");
		expect(read.mock.calls).toEqual([["a"], ["b"], ["a"]]);
	});

	it("keeps Settings scoped to the destination without re-reading it when the workspace catches up", async () => {
		await render("a", "a", "/a");
		await render("a", "b", "/b");
		expect(latest.settingsProjectId).toBe("b");
		expect(latest.settingsRuntimeProjectConfig?.projectConfigPath).toBe("b");
		expect(latest.runtimeProjectConfig).toBeNull();
		await render("b", "b", "/b");
		expect(latest.runtimeProjectConfig?.projectConfigPath).toBe("b");
		expect(read.mock.calls).toEqual([["a"], ["b"]]);
	});

	it("ignores a superseded destination read and keeps focus refresh active only for the new scope", async () => {
		const cancelled = holdRead();
		await render("a", "a", "/a");
		await render("a", "b");
		await render("b", "b", "/b");
		await act(async () => cancelled(createTestRuntimeConfigResponse({ projectConfigPath: "/a/config" })));
		expect(latest.runtimeProjectConfig?.projectConfigPath).toBe("b");
		await act(async () => {
			window.dispatchEvent(new Event("focus"));
		});
		expect(read.mock.calls).toEqual([["a"], ["b"], ["b"]]);
	});

	it("refreshes once per invalidation or paired save callback and rejects a late pre-relocation read", async () => {
		await render("a", "a", "/old");
		await act(async () => {
			latest.refreshRuntimeProjectConfig();
			latest.refreshSettingsRuntimeProjectConfig();
		});
		expect(read).toHaveBeenCalledTimes(2);
		const stale = holdRead();
		await act(async () => invalidateRuntimeConfig());
		expect(read).toHaveBeenCalledTimes(3);
		const fresh = holdRead();
		await render("a", "a", "/new");
		expect(read).toHaveBeenCalledTimes(4);
		expect(latest.runtimeProjectConfig).toBeNull();
		expect(latest.settingsRuntimeProjectConfig).toBeNull();
		const next = createTestRuntimeConfigResponse({ projectConfigPath: "/new/config" });
		await act(async () => fresh(next));
		await act(async () => stale(createTestRuntimeConfigResponse({ projectConfigPath: "/old/config" })));
		expect(latest.runtimeProjectConfig).toBe(next);
		expect(latest.settingsRuntimeProjectConfig).toBe(next);
	});
});
