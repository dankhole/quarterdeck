import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppDialogs } from "@/components/app/app-dialogs";
import { TopBar } from "@/components/app/top-bar";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { type UseAppDialogsResult, useAppDialogs } from "@/hooks/app/use-app-dialogs";
import type { RuntimeConfigResponse } from "@/runtime/types";
import { createTestRuntimeConfigResponse } from "@/test-utils/runtime-config-factory";

function importGate() {
	let release!: () => void;
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	const wait = vi.fn(async (load: () => Promise<Record<string, unknown>>) => {
		await pending;
		return load();
	});
	return {
		wait,
		async finish() {
			release();
			await wait.mock.results[0]?.value;
			await vi.dynamicImportSettled();
		},
	};
}

const settings = importGate();
const shortcuts = importGate();
vi.mock("@/components/settings/runtime-settings-dialog", (importOriginal) => settings.wait(importOriginal));
vi.mock("@/components/settings/prompt-shortcut-editor-dialog", (importOriginal) => shortcuts.wait(importOriginal));
// Exclude unrelated terminal, theme and nested editor sections from the app-level opening tests.
vi.mock("@/components/settings/display-sections", () => ({
	AiFeaturesSection: () => null,
	NotificationsSection: () => null,
	TerminalSection: () => null,
}));
vi.mock("@/components/settings/appearance-section", () => ({ AppearanceSection: () => null }));
vi.mock("@/components/settings/prompt-shortcut-defaults-section", () => ({
	PromptShortcutDefaultsSection: () => null,
}));

let dialogs: UseAppDialogsResult;
vi.mock("@/providers/dialog-provider", () => ({
	useDialogContext: () => {
		dialogs = useAppDialogs({ handleCancelCreateTask: vi.fn() });
		const [isPanelOpen, setPanelOpen] = useState(false);
		return {
			...dialogs,
			diagnostics: { isPanelOpen, openPanel: () => setPanelOpen(true), closePanel: () => setPanelOpen(false) },
		};
	},
}));
vi.mock("@/components/diagnostics", () => ({
	DiagnosticsPanel: () => <div>Panel contents</div>,
	DiagnosticsShelf: () => null,
}));
vi.mock("@/components/app/project-dialogs", () => ({ ProjectDialogs: () => null }));
vi.mock("@/components/task", () => ({}));
vi.mock("@/hooks/app", () => ({ useDesktopDraftProtection: vi.fn() }));
vi.mock("@/hooks/board/use-task-creation-destination", () => ({ useTaskCreationDestination: () => ({}) }));
vi.mock("@/providers/task-editor-provider", () => ({ useTaskEditorContext: () => ({ taskEditor: {} }) }));
vi.mock("@/providers/git-provider", () => ({ useGitContext: () => ({ gitActionError: null }) }));
vi.mock("@/providers/interactions-provider", () => ({ useInteractionsContext: () => ({}) }));
vi.mock("@/providers/project-provider", () => ({
	useProjectNavigationContext: () => ({
		currentProjectAvailability: { status: "unavailable" },
		projects: [
			{ id: "alpha", name: "Alpha", path: "/alpha" },
			{ id: "beta", name: "Beta", path: "/beta" },
		],
	}),
	useProjectSyncContext: () => ({}),
}));
const runtime = {
	settingsProjectId: "alpha",
	settingsRuntimeProjectConfig: createTestRuntimeConfigResponse({
		projectConfigPath: "/alpha/config.json",
		defaultUseWorktree: true,
	}),
	runtimeProjectConfig: createTestRuntimeConfigResponse({
		promptShortcuts: [{ label: "Docs", prompt: "Write docs" }],
		hiddenDefaultPromptShortcuts: ["implement"],
	}) as RuntimeConfigResponse | null,
	refreshRuntimeProjectConfig: vi.fn(),
	refreshSettingsRuntimeProjectConfig: vi.fn(),
};
vi.mock("@/providers/project-runtime-provider", () => ({ useProjectRuntimeContext: () => runtime }));
vi.mock("@/resize/layout-customizations", () => ({
	useLayoutCustomizations: () => ({ resetLayoutCustomizations: vi.fn() }),
}));
const saveSettings = vi.fn(async (_projectId: string, _changes: unknown) => true);
vi.mock("@/runtime/use-runtime-config", () => ({
	useRuntimeConfig: (_open: boolean, projectId: string, config: RuntimeConfigResponse) => ({
		config,
		save: (changes: unknown) => saveSettings(projectId, changes),
	}),
}));

const bar = { width: 1400 };
vi.mock("@/utils/react-use", async (original) => ({
	...(await original<Record<string, unknown>>()),
	useMeasure: () => [null, bar],
}));
const savePromptShortcuts = vi.fn(async () => true);
let root: Root;
function render(newerDialog = false) {
	return act(async () =>
		root.render(
			<>
				<TooltipProvider>
					<TopBar
						scopeType="task"
						selectedTaskId="task"
						activePromptShortcut={{ label: "Docs", prompt: "Write docs" }}
						onRunPromptShortcut={vi.fn()}
						onManagePromptShortcuts={() => dialogs.setPromptShortcutEditorOpen(true)}
					/>
				</TooltipProvider>
				<AppDialogs onOpenCreatedTask={vi.fn()} savePromptShortcuts={savePromptShortcuts} />
				<Dialog open={newerDialog} onOpenChange={vi.fn()}>
					<DialogHeader title="New task" />
				</Dialog>
			</>,
		),
	);
}
function button(label: string) {
	const match = [...document.querySelectorAll("button")].find((el) => el.textContent === label);
	if (!match) throw new Error(`Missing button: ${label}`);
	return match;
}

beforeEach(() => {
	bar.width = 1400;
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
	await act(async () => root.unmount());
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

// This test transforms the real Settings dependency graph inside the gated import, not at collection.
it("pins Settings before loading and preserves the draft, Diagnostics focus and save destination", {
	timeout: 20_000,
}, async () => {
	const hydrated = runtime.settingsRuntimeProjectConfig;
	runtime.settingsRuntimeProjectConfig = createTestRuntimeConfigResponse({
		projectConfigPath: "/alpha/config.json",
		defaultUseWorktree: false,
	});
	await render();
	expect(settings.wait).not.toHaveBeenCalled();
	const opener = document.body.appendChild(document.createElement("button"));
	opener.focus();
	await act(async () => dialogs.handleOpenSettings("shortcuts"));
	await vi.waitFor(() => expect(settings.wait).toHaveBeenCalledOnce());
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Settings");
	runtime.settingsRuntimeProjectConfig = hydrated;
	await render();
	runtime.settingsProjectId = "beta";
	runtime.settingsRuntimeProjectConfig = createTestRuntimeConfigResponse({ projectConfigPath: "/beta/config.json" });
	await render(true);
	const newerFocus = document.activeElement;
	expect(newerFocus?.closest('[role="dialog"]')?.textContent).toContain("New task");
	await act(settings.finish);
	expect(document.activeElement).toBe(newerFocus);
	await render();
	expect(document.getElementById("settings-category-heading")?.textContent).toBe("Command shortcuts");
	expect(document.body.textContent).toContain("Settings remain for Alpha");
	await act(async () => button("Task creation").click());
	await act(async () => document.querySelector<HTMLInputElement>('input[type="radio"][value="shared"]')!.click());
	await act(async () => button("Diagnostics & AI setup").click());
	const diagnosticsOpener = button("Open Diagnostics");
	await act(async () => diagnosticsOpener.click());
	const panels = document.querySelectorAll('[role="dialog"]');
	expect(panels).toHaveLength(2);
	expect(panels[1]?.textContent).toContain("Panel contents");
	await act(async () => panels[1]!.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click());
	await vi.waitFor(() => expect(document.activeElement === diagnosticsOpener).toBe(true));
	await act(async () => button("Save changes").click());
	expect(saveSettings).toHaveBeenCalledWith("alpha", expect.objectContaining({ defaultUseWorktree: false }));
	expect(runtime.refreshRuntimeProjectConfig).toHaveBeenCalledOnce();
	expect(runtime.refreshSettingsRuntimeProjectConfig).toHaveBeenCalledOnce();
	expect(dialogs.isSettingsOpen).toBe(false);
	await vi.waitFor(() => expect(document.activeElement === opener).toBe(true));
});

it("dismisses the loading editor, then uses the new opening's shortcuts and hidden defaults across refreshes", async () => {
	await render();
	expect(shortcuts.wait).not.toHaveBeenCalled();
	const trigger = document.querySelector<HTMLButtonElement>('[aria-label="Select prompt shortcut"]')!;
	async function manage() {
		await act(async () =>
			document.querySelector<HTMLButtonElement>('[aria-label="Select prompt shortcut"]')!.click(),
		);
		await act(async () => {
			const item = button("Manage shortcuts...");
			item.focus();
			item.click();
		});
	}
	await manage();
	await vi.waitFor(() => expect(shortcuts.wait).toHaveBeenCalledOnce());
	await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!.click());
	expect(dialogs.promptShortcutEditorOpen).toBe(false);
	await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	bar.width = 880;
	await render();
	const more = document.querySelector<HTMLButtonElement>('button[aria-label="More toolbar actions"]')!;
	await act(async () => more.click());
	await manage();
	const latest = [{ label: "Review", prompt: "Review docs" }];
	runtime.runtimeProjectConfig = createTestRuntimeConfigResponse({
		promptShortcuts: latest,
		hiddenDefaultPromptShortcuts: ["test"],
	});
	await render();
	await act(shortcuts.finish);
	expect(document.querySelector("textarea")?.value).toBe("Review docs");
	runtime.runtimeProjectConfig = null;
	await render();
	runtime.runtimeProjectConfig = createTestRuntimeConfigResponse({ promptShortcuts: [] });
	await render();
	expect(document.querySelector("textarea")?.value).toBe("Review docs");
	await act(async () => button("Save").click());
	expect(savePromptShortcuts).toHaveBeenCalledWith(latest, ["test"]);
	await vi.waitFor(() => expect(document.activeElement === more).toBe(true));
	expect(dialogs.promptShortcutEditorOpen).toBe(false);
});
