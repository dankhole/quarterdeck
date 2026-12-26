import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useProjectNavigation } from "./use-project-navigation";

const fixture = vi.hoisted(() => ({ isRuntimeDisconnected: false, preloadProject: vi.fn() }));
vi.mock("@/runtime/project-preload-cache", () => ({ preloadProjectState: fixture.preloadProject }));
vi.mock("@/runtime/use-runtime-state-stream", () => ({
	useRuntimeStateStream: () => ({
		currentProjectId: "current",
		projects: [{ id: "current" }, { id: "other" }],
		hasReceivedSnapshot: true,
		isRuntimeDisconnected: fixture.isRuntimeDisconnected,
	}),
}));
vi.mock("@/hooks/git/file-editor-cache", () => ({ reconcileFileEditorProjects: vi.fn() }));

it("withdraws the Projects mouse preload callback during a disconnect or project switch", ({ onTestFinished }) => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const root = createRoot(document.createElement("div"));
	onTestFinished(() => {
		act(() => root.unmount());
		vi.unstubAllGlobals();
	});
	let navigation!: ReturnType<typeof useProjectNavigation>;
	const onProjectSwitchStart = vi.fn();
	function Harness() {
		navigation = useProjectNavigation({ onProjectSwitchStart });
		return null;
	}
	const render = () => act(() => root.render(<Harness />));
	render();
	navigation.handlePreloadProject?.("current");
	navigation.handlePreloadProject?.("other");
	expect(fixture.preloadProject).toHaveBeenCalledExactlyOnceWith("other");

	fixture.isRuntimeDisconnected = true;
	render();
	expect(navigation.handlePreloadProject).toBeUndefined();
	fixture.isRuntimeDisconnected = false;
	render();
	expect(navigation.handlePreloadProject).toBeTypeOf("function");

	act(() => navigation.handleSelectProject("other"));
	expect(navigation.isProjectSwitching).toBe(true);
	expect(navigation.handlePreloadProject).toBeUndefined();
});
