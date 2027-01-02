import { DEFAULT_PROMPT_SHORTCUTS } from "@runtime-config-defaults";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RuntimeSettingsDialog as RuntimeSettingsDialogComponent } from "@/components/settings/runtime-settings-dialog";
import type { SettingsProject } from "@/components/settings/settings-navigation";
import { DesktopEnvironmentProvider } from "@/providers/desktop-environment-provider";
import type { RuntimeConfigResponse, RuntimeConfigSaveRequest } from "@/runtime/types";
import { createTestAgentDef, createTestRuntimeConfigResponse } from "@/test-utils/runtime-config-factory";
import { getAppTheme, setAppTheme } from "@/theme/app-theme";
import { APP_THEMES, type AppThemeId } from "@/theme/theme-catalog";

const resetLayoutCustomizationsMock = vi.hoisted(() => vi.fn());
const saveMock = vi.hoisted(() => vi.fn(async (_request: RuntimeConfigSaveRequest): Promise<boolean> => true));
const refreshMock = vi.hoisted(() => vi.fn());
const invalidateWorkSettingsMock = vi.hoisted(() => vi.fn());
const configTargetsMock = vi.hoisted(() => vi.fn());
const fetchPromptConfigMock = vi.hoisted(() => vi.fn());
const restoreDefaultsMock = vi.hoisted(() => vi.fn());
const configHookState = vi.hoisted(() => ({
	isLoading: false,
	isSaving: false,
	configOverride: undefined as RuntimeConfigResponse | null | undefined,
}));

const DEFAULT_PROJECTS: readonly SettingsProject[] = [
	{ id: "project-1", name: "Test project", path: "/tmp/project" },
	{ id: "atlas", name: "Atlas", path: "/atlas" },
];

function RuntimeSettingsDialog({
	projects = DEFAULT_PROJECTS,
	...props
}: Omit<ComponentProps<typeof RuntimeSettingsDialogComponent>, "projects"> & {
	projects?: readonly SettingsProject[];
}): React.ReactElement | null {
	return (
		<DesktopEnvironmentProvider>
			<RuntimeSettingsDialogComponent {...props} projects={projects} />
		</DesktopEnvironmentProvider>
	);
}

vi.mock("@runtime-agent-catalog", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	getRuntimeAgentCatalogEntry: vi.fn((agentId: string) => ({
		id: agentId,
		installUrl: null,
	})),
	getRuntimeLaunchSupportedAgentCatalog: vi.fn(() => [
		{ id: "claude", label: "Claude Code", binary: "claude" },
		{ id: "codex", label: "OpenAI Codex", binary: "codex" },
	]),
}));

vi.mock("@/resize/layout-customizations", () => ({
	useLayoutCustomizations: () => ({
		layoutResetNonce: 0,
		resetLayoutCustomizations: resetLayoutCustomizationsMock,
	}),
}));

vi.mock("@/hooks/work/work-state", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	invalidateWorkSettings: invalidateWorkSettingsMock,
	useWorkRuntimeState: () => ({ data: { enabled: false, profiles: [], activeProfileId: null } }),
}));

vi.mock("@/runtime/use-runtime-config", () => ({
	useRuntimeConfig: (_open: boolean, projectId: string | null, initialConfig?: RuntimeConfigResponse | null) => {
		configTargetsMock(projectId);
		return {
			config:
				configHookState.configOverride === undefined ? (initialConfig ?? null) : configHookState.configOverride,
			isLoading: configHookState.isLoading,
			isSaving: configHookState.isSaving,
			refresh: refreshMock,
			save: saveMock,
		};
	},
}));

vi.mock("@/runtime/runtime-config-query", () => ({
	openFileOnHost: vi.fn(async () => ({ outcome: "native" })),
	fetchRuntimeConfig: fetchPromptConfigMock,
	saveRuntimeConfig: restoreDefaultsMock,
}));

vi.mock("@/utils/notification-audio", () => ({
	notificationAudioPlayer: {
		ensureContext: vi.fn(),
		preloadSounds: vi.fn(async () => {}),
		play: vi.fn(),
		dispose: vi.fn(),
		loadedBufferCount: 0,
	},
}));

function findButtonByText(container: ParentNode, text: string): HTMLButtonElement | null {
	return (Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === text) ??
		null) as HTMLButtonElement | null;
}

function findSwitchByLabel(container: ParentNode, label: string): HTMLButtonElement | null {
	return (
		Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="switch"]')).find((control) => {
			const id = control.getAttribute("aria-labelledby");
			return (id ? document.getElementById(id)?.textContent?.trim() : control.getAttribute("aria-label")) === label;
		}) ?? null
	);
}

function findSelectByLabel(container: ParentNode, label: string): HTMLSelectElement {
	const control = Array.from(container.querySelectorAll("select")).find((select) =>
		Array.from(select.labels ?? []).some((element) => element.textContent?.trim() === label),
	);
	if (!control) throw new Error(`Missing select labelled ${label}`);
	return control;
}

async function navigateTo(title: string): Promise<void> {
	const nav = document.body.querySelector('nav[aria-label="Settings categories"]');
	const button = nav && findButtonByText(nav, title);
	expect(button).toBeInstanceOf(HTMLButtonElement);
	await act(async () => button?.click());
	expect(document.getElementById("settings-category-heading")?.textContent).toBe(title);
}

function themeRadio(theme: AppThemeId): HTMLInputElement {
	const input = document.querySelector<HTMLInputElement>(`#settings-page-appearance input[value="${theme}"]`);
	if (!input) throw new Error(`No theme radio for ${theme}`);
	return input;
}

function createSavedConfig(overrides?: Partial<RuntimeConfigResponse>): RuntimeConfigResponse {
	return createTestRuntimeConfigResponse({
		detectedCommands: [],
		globalConfigPath: "/tmp/.quarterdeck/config.json",
		projectConfigPath: null,
		llmConfigured: true,
		...overrides,
	});
}

const savedConfig = createSavedConfig();

describe("RuntimeSettingsDialog", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		resetLayoutCustomizationsMock.mockReset();
		refreshMock.mockReset();
		invalidateWorkSettingsMock.mockReset();
		configTargetsMock.mockClear();
		fetchPromptConfigMock.mockReset().mockResolvedValue(savedConfig);
		restoreDefaultsMock
			.mockReset()
			.mockImplementation(async (id: string | null, updates: RuntimeConfigSaveRequest) => {
				if (id !== null) throw new Error("Expected global prompt shortcuts save");
				return createSavedConfig({
					promptShortcuts: updates.promptShortcuts,
					hiddenDefaultPromptShortcuts: updates.hiddenDefaultPromptShortcuts,
				});
			});
		configHookState.isLoading = false;
		configHookState.isSaving = false;
		configHookState.configOverride = undefined;
		saveMock.mockReset();
		saveMock.mockResolvedValue(true);
		Object.defineProperty(window, "quarterdeckDesktopEnvironment", {
			configurable: true,
			value: {
				version: 1,
				getSnapshot: async () => ({
					ownership: "owned",
					source: "inherited",
					failureReason: null,
					appliedDirectories: [],
					appliedImportLoginShellEnvironment: false,
					preferences: { importLoginShellEnvironment: false, extraExecutableDirectories: [] },
				}),
				request: vi.fn(),
			},
		});
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		if (getAppTheme() !== "quarterdeck") setAppTheme("quarterdeck");
		Reflect.deleteProperty(window, "quarterdeckDesktopEnvironment");
		document.body.innerHTML = "";
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("opens generic settings on Agents with grouped rail and a labelled narrow-screen select", async () => {
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog open projectId={null} initialConfig={savedConfig} onOpenChange={() => {}} />,
			),
		);
		const heading = document.getElementById("settings-category-heading");
		expect(heading?.textContent).toBe("Agents");
		expect(heading?.parentElement?.textContent).toContain("Use Save changes to apply edits.");
		expect(document.body.querySelector('nav button[aria-current="page"]')?.textContent).toBe("Agents");
		const groupLabels = Array.from(document.body.querySelectorAll("nav ul[aria-labelledby]")).map(
			(list) => document.getElementById(list.getAttribute("aria-labelledby")!)?.textContent,
		);
		expect(groupLabels).toEqual(["All projects", "Project: No project selected", "This desktop", "Tools"]);
		const select = document.getElementById("settings-category") as HTMLSelectElement;
		expect(select.labels?.[0]?.textContent).toBe("Settings category");
		expect(select.closest(".kb-floating-field.kb-floating-picker")?.querySelector(".kb-floating-label")).toBe(
			select.labels?.[0],
		);
		expect(Array.from(select.querySelectorAll("optgroup")).map((group) => group.label)).toEqual([
			"All projects",
			"Project: No project selected",
			"This desktop",
			"Tools",
		]);
		const appearanceOption = select.querySelector('optgroup[label="This desktop"] option[value="appearance"]');
		expect(appearanceOption?.textContent).toBe("Appearance");
		await act(async () => {
			select.value = "appearance";
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(document.getElementById("settings-page-appearance")?.hidden).toBe(false);
		expect(document.getElementById("settings-page-agents")?.hidden).toBe(true);
		expect(document.getElementById("settings-category-heading")?.parentElement?.textContent).toContain(
			"Theme and display preferences apply right away on this desktop. They aren't part of Save changes.",
		);
		expect(themeRadio("quarterdeck").checked).toBe(true);
		expect(themeRadio("catppuccin-mocha").checked).toBe(false);
		await act(async () => themeRadio("catppuccin-mocha").click());
		expect(themeRadio("catppuccin-mocha").checked).toBe(true);
		expect(findButtonByText(document.body, "Done")).not.toBeNull();
		expect(findButtonByText(document.body, "Save changes")).toBeNull();
		expect(document.getElementById("settings-unsaved-changes")?.textContent).toBe("");
		expect(saveMock).not.toHaveBeenCalled();
		await navigateTo("Runtime environment");
		expect(document.getElementById("settings-category-heading")?.parentElement?.textContent).toContain(
			"Launch preferences for this desktop app only",
		);
		await navigateTo("Appearance");
		expect(themeRadio("catppuccin-mocha").checked).toBe(true);
	});

	it("opens the environment warning at the affected agent without changing the selection", async () => {
		const config = createTestRuntimeConfigResponse({
			selectedAgentId: "codex",
			agents: [
				createTestAgentDef("codex", {
					label: "OpenAI Codex",
					installed: false,
					configured: true,
					status: "missing",
					statusMessage: "Codex was not found on PATH.",
				}),
			],
		});
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open
					projectId={null}
					initialSection="runtime-environment"
					initialConfig={config}
					onOpenChange={() => {}}
				/>,
			),
		);
		expect(document.getElementById("settings-category-heading")?.textContent).toBe("Runtime environment");
		const page = document.getElementById("settings-page-runtime-environment");
		expect(page?.textContent).toContain("OpenAI Codex is still selected.");
		expect(page?.textContent).toContain("Codex was not found on PATH.");
		expect(saveMock).not.toHaveBeenCalled();
	});

	it("distinguishes the page-level saves from the main form save", async () => {
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog open projectId="project-1" initialConfig={savedConfig} onOpenChange={() => {}} />,
			),
		);
		const description = () => document.getElementById("settings-category-heading")?.parentElement?.textContent;
		await navigateTo("Integrations");
		expect(description()).toContain("Nothing is posted to the hosts.");
		expect(findButtonByText(document.body, "Save integrations")).not.toBeNull();
		expect(findButtonByText(document.body, "Save changes")).toBeNull();
		await navigateTo("Work");
		expect(description()).toContain("Use Save profile for profile edits.");
		expect(findButtonByText(document.body, "Save changes")?.disabled).toBe(true);
		expect(saveMock).not.toHaveBeenCalled();
	});

	it("saves Cards and lists and Toolbar and file tabs controls immediately using the existing storage key", async () => {
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog open projectId={null} initialConfig={savedConfig} onOpenChange={() => {}} />,
			),
		);
		await navigateTo("Appearance");
		const group = Array.from(document.querySelectorAll("#settings-page-appearance fieldset")).find(
			(element) => element.querySelector("legend")?.textContent === "Cards and lists",
		);
		expect(group).toBeDefined();
		const toolbar = Array.from(document.querySelectorAll("#settings-page-appearance fieldset")).find(
			(element) => element.querySelector("legend")?.textContent === "Toolbar and file tabs",
		);
		expect(toolbar).toBeDefined();
		const key = "quarterdeck.card-list-display";
		try {
			const taskCardStyle = findSelectByLabel(group!, "Board card style");
			expect(taskCardStyle.selectedOptions[0]?.textContent).toBe("Color Wash");
			await act(async () => {
				taskCardStyle.value = "dock";
				taskCardStyle.dispatchEvent(new Event("change", { bubbles: true }));
			});
			expect(taskCardStyle.selectedOptions[0]?.textContent).toBe("Dock");
			expect(JSON.parse(window.localStorage.getItem(key) ?? "")).toMatchObject({ taskCardStyle: "dock" });
			const sidebarCardStyle = findSelectByLabel(group!, "Sidebar card style");
			expect(sidebarCardStyle.value).toBe("corner-cap");
			expect(Array.from(sidebarCardStyle.options, (option) => option.label)).toEqual([
				"Cut cap",
				"Inset pair",
				"Vertical shelf",
				"Horizontal shelf",
			]);
			await act(async () => {
				sidebarCardStyle.value = "horizontal-shelf";
				sidebarCardStyle.dispatchEvent(new Event("change", { bubbles: true }));
			});
			expect(sidebarCardStyle.selectedOptions[0]?.textContent).toBe("Horizontal shelf");
			expect(JSON.parse(window.localStorage.getItem(key) ?? "")).toMatchObject({
				taskCardStyle: "dock",
				sidebarCardStyle: "horizontal-shelf",
			});

			for (const [label, defaultChecked] of [
				["Show lines changed", false],
				["Show agent", false],
				["Show status icons", true],
				["Show new-result notifications", true],
				["Keep a grey eye on task cards", false],
				["Keep a grey eye on project cards", true],
				["Tint sidebar cards", true],
				["Tint cards by task", true],
				["Recessed card text", false],
				["Two-line titles", false],
				["Show project location", false],
			] as const) {
				const toggle = findSwitchByLabel(group!, label);
				expect(toggle?.getAttribute("aria-checked")).toBe(String(defaultChecked));
				expect(toggle?.getAttribute("aria-describedby")).toBeTruthy();
				await act(async () => toggle?.click());
				expect(toggle?.getAttribute("aria-checked")).toBe(String(!defaultChecked));
			}
			const notificationToggle = findSwitchByLabel(group!, "Show new-result notifications");
			const notificationHelp = document.getElementById(notificationToggle?.getAttribute("aria-describedby") ?? "");
			expect(notificationHelp?.textContent).toBe(
				"Show an eye for unread results on task cards. In the default style, Projects shows the total ready for review in green if any are unread.",
			);
			const sidebarTint = findSwitchByLabel(group!, "Tint sidebar cards");
			const taskTint = findSwitchByLabel(group!, "Tint cards by task");
			expect(taskTint?.parentElement?.nextElementSibling).toBe(sidebarTint?.parentElement);
			expect(sidebarTint?.matches(":disabled")).toBe(true);
			for (const [label, description] of [
				["Show navigation labels", "Show names below the icons"],
				["Show Diagnostics in toolbar menu", "Add Diagnostics to More toolbar actions"],
				["Show Usage in toolbar menu", "Add Usage to More toolbar actions"],
				["Code font for file tabs", "Use a fixed-width font for open file tabs"],
			] as const) {
				expect(findSwitchByLabel(group!, label)).toBeNull();
				const toggle = findSwitchByLabel(toolbar!, label);
				const descriptionId = toggle?.getAttribute("aria-describedby");
				expect(document.getElementById(descriptionId ?? "")?.textContent).toContain(description);
				expect(toggle?.getAttribute("aria-checked")).toBe("true");
				await act(async () => toggle?.click());
				expect(toggle?.getAttribute("aria-checked")).toBe("false");
			}
			const placement = findSelectByLabel(group!, "Project activity placement");
			expect(placement.selectedOptions[0]?.textContent).toBe("Beside the name");
			await act(async () => {
				placement.value = "below";
				placement.dispatchEvent(new Event("change", { bubbles: true }));
			});
			expect(placement.selectedOptions[0]?.textContent).toBe("Below the name");
			expect(JSON.parse(window.localStorage.getItem(key) ?? "")).toEqual({
				taskCardStyle: "dock",
				sidebarCardStyle: "horizontal-shelf",
				showLineCounts: true,
				showAgent: true,
				showStatusIcons: false,
				showNewResultNotifications: false,
				keepSeenTaskReviewIcon: true,
				keepSeenProjectReviewIcon: false,
				tintCardsByTask: false,
				tintSidebarCards: false,
				recessedCardText: true,
				twoLineTitles: true,
				showProjectLocation: true,
				codeFontForNames: false,
				showNavigationLabels: false,
				showDiagnosticsButton: false,
				showUsageButton: false,
				projectActivityPlacement: "below",
			});
			expect(findButtonByText(document.body, "Done")).not.toBeNull();
			expect(findButtonByText(document.body, "Save changes")).toBeNull();
			expect(document.getElementById("settings-unsaved-changes")?.textContent).toBe("");
			expect(saveMock).not.toHaveBeenCalled();
		} finally {
			window.localStorage.removeItem(key);
		}
	});

	it("offers every built-in theme with an accessible label, readable description, and isolated swatches", async () => {
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog open projectId={null} initialConfig={savedConfig} onOpenChange={() => {}} />,
			),
		);
		await navigateTo("Appearance");
		const radios = document.querySelectorAll<HTMLInputElement>('#settings-page-appearance input[type="radio"]');
		expect(Array.from(radios, (radio) => radio.value)).toEqual([
			"quarterdeck",
			"mobile",
			"slate",
			"blue-gray",
			"catppuccin-mocha",
			"gruvbox-dark",
		]);

		for (const { id, label, description } of APP_THEMES) {
			const radio = themeRadio(id);
			expect(document.getElementById(radio.getAttribute("aria-labelledby") ?? "")?.textContent).toBe(label);
			const descriptionEl = document.getElementById(radio.getAttribute("aria-describedby") ?? "");
			expect(descriptionEl?.textContent).toBe(description);
			expect(descriptionEl?.classList.contains("kb-meta-text")).toBe(true);
			const palette = radio.closest("label")?.querySelector<HTMLElement>("[data-theme-preview]");
			expect(palette?.dataset.themePreview).toBe(id);
			expect(palette?.getAttribute("aria-hidden")).toBe("true");
			expect(
				Array.from(palette?.children ?? [], (child) =>
					[...child.classList].find((className) => className.startsWith("bg-(--")),
				),
			).toEqual(["bg-(--layout-chrome)", "bg-(--layout-panel)", "bg-(--palette-surface)"]);
			expect(palette?.lastElementChild?.children).toHaveLength(2);
			await act(async () => {
				radio.focus();
				radio.click();
			});
			expect(radio.checked).toBe(true);
			expect(document.activeElement).toBe(radio);
			expect(getAppTheme()).toBe(id);
		}
	});

	it.each([
		{ state: "loading", isLoading: true, projectId: null },
		{ state: "unavailable", isLoading: false, projectId: null },
		{ state: "bound to a missing project", isLoading: false, projectId: "missing" },
	])("allows theme changes with runtime settings $state", async ({ isLoading, projectId }) => {
		configHookState.isLoading = isLoading;
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open
					projectId={projectId}
					projects={[]}
					initialConfig={projectId ? savedConfig : undefined}
					onOpenChange={() => {}}
				/>,
			),
		);
		await navigateTo("Appearance");
		await act(async () => themeRadio("blue-gray").click());
		expect(themeRadio("blue-gray").checked).toBe(true);
		expect(getAppTheme()).toBe("blue-gray");
		expect(findButtonByText(document.body, "Done")).not.toBeNull();
		expect(findButtonByText(document.body, "Save changes")).toBeNull();
		expect(saveMock).not.toHaveBeenCalled();
	});

	it("keeps the guarded footer on Appearance when another page has edits", async () => {
		const onOpenChange = vi.fn();
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open
					projectId="project-1"
					initialConfig={savedConfig}
					onOpenChange={onOpenChange}
				/>,
			),
		);
		await navigateTo("Terminal & editor");
		await act(async () => findSwitchByLabel(document.body, "Show generated worktrees")?.click());
		await navigateTo("Appearance");
		expect(findButtonByText(document.body, "Done")).toBeNull();
		expect(findButtonByText(document.body, "Cancel")).not.toBeNull();
		expect(findButtonByText(document.body, "Save changes")?.disabled).toBe(false);
		expect(onOpenChange).not.toHaveBeenCalled();
	});

	it("reports a theme write failure inline without changing the applied selection", async () => {
		setAppTheme("blue-gray");
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog open projectId={null} initialConfig={savedConfig} onOpenChange={() => {}} />,
			),
		);
		await navigateTo("Appearance");
		expect(themeRadio("blue-gray").checked).toBe(true);
		const write = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
			throw new DOMException("Storage is unavailable", "QuotaExceededError");
		});
		try {
			await act(async () => themeRadio("quarterdeck").click());
		} finally {
			write.mockRestore();
		}
		expect(themeRadio("blue-gray").checked).toBe(true);
		expect(themeRadio("quarterdeck").checked).toBe(false);
		expect(getAppTheme()).toBe("blue-gray");
		const page = document.getElementById("settings-page-appearance");
		expect(page?.querySelector('[role="alert"]')?.textContent).toContain("Could not save the theme");
		await act(async () => themeRadio("quarterdeck").click());
		expect(themeRadio("quarterdeck").checked).toBe(true);
		expect(page?.querySelector('[role="alert"]')).toBeNull();
	});

	it("explains config load failures outside the selected page and offers a retry", async () => {
		await act(async () =>
			root.render(<RuntimeSettingsDialog open projectId={null} projects={[]} onOpenChange={() => {}} />),
		);
		const alert = document.body.querySelector('[role="alert"]');
		expect(alert?.textContent).toContain("Could not load runtime settings");
		expect(alert?.closest("[hidden]")).toBeNull();
		expect(findButtonByText(document.body, "Save changes")?.disabled).toBe(true);
		await navigateTo("Task creation");
		expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("Could not load runtime settings");
		await act(async () => findButtonByText(document.body, "Retry loading settings")?.click());
		expect(refreshMock).toHaveBeenCalledOnce();
	});

	it("honors the initial shortcut entry without a project, ignores entry changes while open, and resets on reopen", async () => {
		const props = { projectId: null, projects: [], initialConfig: savedConfig, onOpenChange: vi.fn() };
		await act(async () => root.render(<RuntimeSettingsDialog {...props} open initialSection="shortcuts" />));
		expect(document.getElementById("settings-category-heading")?.textContent).toBe("Command shortcuts");
		expect(document.getElementById("settings-page-shortcuts")?.textContent).toContain("No project selected");
		await navigateTo("Agents");
		await act(async () => root.render(<RuntimeSettingsDialog {...props} open initialSection={null} />));
		await act(async () => root.render(<RuntimeSettingsDialog {...props} open initialSection="shortcuts" />));
		expect(document.getElementById("settings-category-heading")?.textContent).toBe("Agents");
		await act(async () => root.render(<RuntimeSettingsDialog {...props} open={false} />));
		await act(async () => root.render(<RuntimeSettingsDialog {...props} open />));
		expect(document.getElementById("settings-category-heading")?.textContent).toBe("Agents");
	});

	it("blocks closing and repeated submission while the main save is pending", async () => {
		const onOpenChange = vi.fn();
		const onOpenDiagnostics = vi.fn();
		const props = { open: true, projectId: "project-1", initialConfig: savedConfig, onOpenChange, onOpenDiagnostics };
		await act(async () => root.render(<RuntimeSettingsDialog {...props} />));
		await navigateTo("Terminal & editor");
		await act(async () => findSwitchByLabel(document.body, "Show generated worktrees")?.click());
		configHookState.isSaving = true;
		await act(async () => root.render(<RuntimeSettingsDialog {...props} />));
		expect(findButtonByText(document.body, "Save changes")?.disabled).toBe(true);
		expect(findButtonByText(document.body, "Cancel")?.disabled).toBe(true);
		await act(async () => {
			findButtonByText(document.body, "Cancel")?.click();
			document.body.querySelector<HTMLButtonElement>('button[aria-label="Close dialog"]')?.click();
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(onOpenChange).not.toHaveBeenCalled();
		await navigateTo("Diagnostics & AI setup");
		const diagnosticsOpener = findButtonByText(document.body, "Open Diagnostics");
		expect(diagnosticsOpener?.disabled).toBe(true);
		await act(async () => diagnosticsOpener?.click());
		expect(onOpenDiagnostics).not.toHaveBeenCalled();
		configHookState.isSaving = false;
		await act(async () => root.render(<RuntimeSettingsDialog {...props} />));
		expect(diagnosticsOpener?.disabled).toBe(false);
		expect(findSwitchByLabel(document.body, "Show generated worktrees")?.getAttribute("aria-checked")).toBe("true");
		await act(async () => findButtonByText(document.body, "Cancel")?.click());
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it("keeps the unsaved-change live region mounted before the first edit and after reverting", async () => {
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open
					projectId={null}
					projects={[]}
					initialConfig={savedConfig}
					onOpenChange={() => {}}
				/>,
			),
		);
		const liveRegion = document.getElementById("settings-unsaved-changes");
		expect(liveRegion?.getAttribute("aria-live")).toBe("polite");
		expect(liveRegion?.textContent).toBe("");
		await navigateTo("Terminal & editor");
		const toggle = findSwitchByLabel(document.body, "Show generated worktrees");
		await act(async () => toggle?.click());
		expect(document.getElementById("settings-unsaved-changes")).toBe(liveRegion);
		expect(liveRegion?.textContent).toContain("Unsaved changes: All projects");
		await act(async () => toggle?.click());
		expect(document.getElementById("settings-unsaved-changes")).toBe(liveRegion);
		expect(liveRegion?.textContent).toBe("");
	});

	it("opens command shortcuts immediately and identifies the settings target by name and path", async () => {
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open
					projectId="target"
					projects={[{ id: "target", name: "folder", displayName: "Actual project", path: "/workspace/actual" }]}
					initialSection="shortcuts"
					initialConfig={createSavedConfig({ projectConfigPath: "/workspace/actual/config.json" })}
					onOpenChange={() => {}}
				/>,
			),
		);
		expect(document.getElementById("settings-category-heading")?.textContent).toBe("Command shortcuts");
		const header = document.getElementById("settings-category-heading")?.parentElement;
		expect(header?.textContent).toContain("Applies only to Actual project");
		expect(header?.textContent).toContain("/workspace/actual");
		const projectFolder = header?.querySelector("details");
		expect(projectFolder?.open).toBe(false);
		expect(projectFolder?.querySelector("summary")?.textContent).toBe("Project folder");
		const fileAction = header
			?.closest('[role="dialog"]')
			?.querySelector('button[aria-label="Open configuration file for Actual project"]');
		expect(fileAction?.textContent).toBe("Open configuration file");
		expect(fileAction?.getAttribute("title")).toBe("/workspace/actual/config.json");
		expect(document.getElementById("settings-page-shortcuts")?.textContent).not.toContain("Restore defaults");
		await navigateTo("Task creation");
		expect(document.getElementById("settings-page-task-creation")?.textContent).toContain(
			"new tasks in Actual project",
		);
	});

	it("passes the settings target's folder-only mode to task creation without changing its saved preference", async () => {
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open
					projectId="folder"
					projects={[{ id: "folder", name: "Assets", path: "/assets", folderOnly: true }]}
					initialConfig={createSavedConfig({
						projectConfigPath: "/assets/config.json",
						defaultUseWorktree: true,
						worktreeSetupScript: "preserve setup",
					})}
					onOpenChange={() => {}}
				/>,
			),
		);
		await navigateTo("Task creation");
		expect(document.getElementById("settings-page-task-creation")?.textContent).toContain(
			"Shared project folder (fixed)",
		);
		expect(document.querySelector('#settings-page-task-creation input[type="radio"]')).toBeNull();
		expect(document.body.querySelector<HTMLTextAreaElement>("#runtime-settings-worktree-setup")?.value).toBe(
			"preserve setup",
		);
		expect(document.body.querySelector<HTMLTextAreaElement>("#runtime-settings-worktree-setup")?.disabled).toBe(true);
		expect(findButtonByText(document.body, "Save changes")?.disabled).toBe(true);
	});

	it("does not expose project controls for an unavailable settings destination", async () => {
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open
					projectId="missing"
					projects={[
						{
							id: "missing",
							name: "Missing folder",
							path: "/missing",
							availability: { status: "unavailable", reason: "missing" },
						},
					]}
					initialConfig={createSavedConfig({ projectConfigPath: "/missing/config.json" })}
					onOpenChange={() => {}}
				/>,
			),
		);
		expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
			"Save changes is disabled in this project-bound session",
		);
		expect(findButtonByText(document.body, "Save changes")?.disabled).toBe(true);
		await navigateTo("Notifications");
		expect(findSwitchByLabel(document.body, "Play sounds when tasks need attention")?.disabled).toBe(true);
		await navigateTo("Task creation");
		expect(document.getElementById("settings-page-task-creation")?.textContent).toContain(
			"project folder is unavailable",
		);
		expect(document.querySelector('#settings-page-task-creation input[type="radio"]')).toBeNull();
		await navigateTo("Command shortcuts");
		expect(document.getElementById("settings-page-shortcuts")?.textContent).toContain(
			"project folder is unavailable",
		);
	});

	it("retains mixed-scope drafts across categories and saves hidden changes through one main save", async () => {
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open
					projectId="atlas"
					projects={[{ id: "atlas", name: "Atlas", path: "/atlas" }]}
					initialConfig={createSavedConfig({ projectConfigPath: "/atlas/config.json", defaultUseWorktree: true })}
					onOpenChange={() => {}}
				/>,
			),
		);
		await navigateTo("Task creation");
		await act(async () =>
			document.body.querySelector<HTMLInputElement>('input[type="radio"][value="shared"]')?.click(),
		);
		await navigateTo("Terminal & editor");
		await act(async () => findSwitchByLabel(document.body, "Show generated worktrees")?.click());
		expect(document.body.textContent).toContain("Unsaved changes: All projects; Project: Atlas");
		await navigateTo("Task creation");
		expect(document.body.querySelector<HTMLInputElement>('input[type="radio"][value="shared"]')?.checked).toBe(true);
		await navigateTo("Appearance");
		await act(async () => themeRadio("blue-gray").click());
		await act(async () => findButtonByText(document.body, "Save changes")?.click());
		expect(saveMock).toHaveBeenCalledTimes(1);
		expect(saveMock).toHaveBeenCalledWith(
			expect.objectContaining({ defaultUseWorktree: false, showGeneratedWorktrees: true }),
		);
		expect(getAppTheme()).toBe("blue-gray");
	});

	it("saves an unrelated setting without writing or validating untouched legacy shortcut labels", async () => {
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open
					projectId="project-1"
					initialConfig={createSavedConfig({
						projectConfigPath: "/tmp/project/config.json",
						shortcuts: [
							{ id: "run", kind: "run", label: "Legacy duplicate", command: "fake-run" },
							{ id: "test", kind: "test", label: "LEGACY DUPLICATE", command: "fake-test" },
						],
					})}
					onOpenChange={() => {}}
				/>,
			),
		);
		await navigateTo("Git branches");
		await act(async () => findSwitchByLabel(document.body, "Group branches by folder")?.click());
		await act(async () => findButtonByText(document.body, "Save changes")?.click());
		expect(saveMock).toHaveBeenCalledWith(expect.objectContaining({ groupBranchesByFolder: true }));
		expect(saveMock.mock.calls[0]?.[0]).not.toHaveProperty("shortcuts");
	});

	it("rejects an external preview path and saves the corrected preview under the same command ID", async () => {
		const savedCommand = { id: "dev", label: "Dev", command: "npm run dev", kind: "run" as const };
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open
					projectId="atlas"
					projects={[{ id: "atlas", name: "Atlas", path: "/atlas" }]}
					initialConfig={createSavedConfig({ projectConfigPath: "/atlas/config.json", shortcuts: [savedCommand] })}
					initialSection="shortcuts"
					onOpenChange={() => {}}
				/>,
			),
		);
		const page = document.getElementById("settings-page-shortcuts");
		const command = page?.querySelector<HTMLInputElement>('input[name="project-shortcut-command-0"]');
		expect(command?.labels?.[0]?.textContent).toBe("Shell command");
		expect(command?.value).toBe(savedCommand.command);
		await act(async () => page?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click());
		const path = page?.querySelector<HTMLInputElement>('input[placeholder="/"]');
		expect(path).toBeDefined();
		const setPath = (value: string) => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(path, value);
			path?.dispatchEvent(new Event("input", { bubbles: true }));
		};
		await act(async () => setPath("//external.test"));
		await act(async () => findButtonByText(document.body, "Save changes")?.click());
		expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("enter a local preview path");
		expect(saveMock).not.toHaveBeenCalled();

		await act(async () => setPath("/dashboard"));
		await act(async () => findButtonByText(document.body, "Save changes")?.click());
		expect(saveMock).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ shortcuts: [{ ...savedCommand, preview: { port: 3000, path: "/dashboard" } }] }),
		);
	});

	it("discards runtime drafts on cancel but keeps the theme and resets category selection on reopen", async () => {
		const onOpenChange = vi.fn();
		const props = { projectId: "atlas", initialConfig: savedConfig, onOpenChange };
		await act(async () => root.render(<RuntimeSettingsDialog {...props} open />));
		await navigateTo("Terminal & editor");
		await act(async () => findSwitchByLabel(document.body, "Show generated worktrees")?.click());
		await navigateTo("Appearance");
		await act(async () => themeRadio("gruvbox-dark").click());
		await act(async () => findButtonByText(document.body, "Cancel")?.click());
		expect(onOpenChange).toHaveBeenCalledWith(false);
		expect(saveMock).not.toHaveBeenCalled();
		await act(async () => root.render(<RuntimeSettingsDialog {...props} open={false} />));
		await act(async () => root.render(<RuntimeSettingsDialog {...props} open />));
		expect(document.getElementById("settings-category-heading")?.textContent).toBe("Agents");
		expect(findButtonByText(document.body, "Save changes")?.disabled).toBe(true);
		await navigateTo("Appearance");
		expect(themeRadio("gruvbox-dark").checked).toBe(true);
		await navigateTo("Terminal & editor");
		expect(findSwitchByLabel(document.body, "Show generated worktrees")?.getAttribute("aria-checked")).toBe("false");
	});

	it("keeps save failures visible outside the selected page and preserves every draft", async () => {
		saveMock.mockRejectedValueOnce(new Error("Unexpected private filesystem details"));
		const onOpenChange = vi.fn();
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog open projectId={null} initialConfig={savedConfig} onOpenChange={onOpenChange} />,
			),
		);
		await navigateTo("Terminal & editor");
		await act(async () => findSwitchByLabel(document.body, "Show generated worktrees")?.click());
		await act(async () => findButtonByText(document.body, "Save changes")?.click());
		expect(onOpenChange).not.toHaveBeenCalled();
		await navigateTo("Agents");
		expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("Could not save runtime settings");
		expect(document.body.querySelector('[role="alert"]')?.closest("[hidden]")).toBeNull();
		await navigateTo("Terminal & editor");
		expect(findSwitchByLabel(document.body, "Show generated worktrees")?.getAttribute("aria-checked")).toBe("true");
		expect(saveMock.mock.calls[0]?.[0]).not.toHaveProperty("defaultUseWorktree");
	});

	it.each(["before", "after"])("retries only the draft with a refresh %s the partial error", async (order) => {
		const initialConfig = createSavedConfig({ projectConfigPath: "/atlas/config.json", defaultUseWorktree: true });
		const onOpenChange = vi.fn();
		const onSaved = vi.fn();
		const render = () =>
			root.render(
				<RuntimeSettingsDialog
					open
					projectId="atlas"
					initialConfig={initialConfig}
					onOpenChange={onOpenChange}
					onSaved={onSaved}
				/>,
			);
		await act(async () => render());
		await navigateTo("Task creation");
		await act(async () => document.querySelector<HTMLInputElement>('input[value="shared"]')?.click());
		await navigateTo("Work");
		await act(async () => findSwitchByLabel(document.body, "Enable Work")?.click());
		const message =
			"Settings partially saved: global settings. Could not save project settings. Retry to save the remaining changes.";
		let rejectSave!: (error: Error) => void;
		saveMock.mockImplementationOnce(
			() =>
				new Promise<boolean>((_resolve, reject) => {
					rejectSave = reject;
				}),
		);
		await act(async () => findButtonByText(document.body, "Save changes")?.click());
		expect(saveMock).toHaveBeenCalledExactlyOnceWith({ workEnabled: true, defaultUseWorktree: false });
		const publish = async () => {
			// A later writer may also have turned Work back off before the refresh.
			configHookState.configOverride = {
				...initialConfig,
				workEnabled: order === "before",
				worktreeSetupScript: "new setup",
			};
			await act(async () => render());
		};
		if (order === "before") await publish();
		await act(async () => rejectSave(new Error(message)));
		expect(document.body.textContent).toContain(message);
		expect(document.getElementById("settings-unsaved-changes")?.textContent).toBe(
			"Unsaved changes: Project: Atlas (all categories).",
		);
		expect(refreshMock).toHaveBeenCalledOnce();
		expect(onSaved).toHaveBeenCalledOnce();
		expect(invalidateWorkSettingsMock).toHaveBeenCalledOnce();
		expect(onOpenChange).not.toHaveBeenCalled();
		if (order === "after") await publish();
		await navigateTo("Task creation");
		expect(document.querySelector<HTMLInputElement>('input[value="shared"]')?.checked).toBe(true);
		expect(document.querySelector<HTMLTextAreaElement>("#runtime-settings-worktree-setup")?.value).toBe("new setup");
		await act(async () => findButtonByText(document.body, "Save changes")?.click());
		expect(saveMock).toHaveBeenLastCalledWith({ defaultUseWorktree: false });
		expect(invalidateWorkSettingsMock).toHaveBeenCalledOnce();
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it("does not mark an edit clean when runtime data temporarily disappears", async () => {
		const initialConfig = createSavedConfig({ projectConfigPath: "/atlas/config.json", defaultUseWorktree: false });
		const draw = () =>
			root.render(
				<RuntimeSettingsDialog open projectId="atlas" initialConfig={initialConfig} onOpenChange={() => {}} />,
			);
		await act(async () => draw());
		await navigateTo("Task creation");
		const isolated = () => document.querySelector<HTMLInputElement>('input[value="isolated"]');
		await act(async () => isolated()?.click());
		configHookState.configOverride = null;
		await act(async () => draw());
		expect(document.getElementById("settings-unsaved-changes")?.textContent).toContain("Project: Atlas");
		expect(findButtonByText(document.body, "Save changes")?.disabled).toBe(true);
		configHookState.configOverride = { ...initialConfig };
		await act(async () => draw());
		expect(isolated()?.checked).toBe(true);
		await act(async () => findButtonByText(document.body, "Save changes")?.click());
		expect(saveMock).toHaveBeenCalledExactlyOnceWith({ defaultUseWorktree: true });
	});

	it("pins open drafts and the save destination when the surrounding project changes", async () => {
		const configA = createSavedConfig({ projectConfigPath: "/alpha/config.json", defaultUseWorktree: true });
		const configB = createSavedConfig({
			projectConfigPath: "/beta/config.json",
			defaultUseWorktree: true,
			worktreeSetupScript: "beta setup",
		});
		const onOpenChange = vi.fn();
		const projects = [
			{ id: "alpha", name: "Alpha", path: "/alpha" },
			{ id: "beta", name: "Beta", path: "/beta" },
		];
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open
					projectId="alpha"
					projects={projects}
					initialConfig={configA}
					onOpenChange={onOpenChange}
				/>,
			),
		);
		await navigateTo("Task creation");
		await act(async () =>
			document.body.querySelector<HTMLInputElement>('input[type="radio"][value="shared"]')?.click(),
		);
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open
					projectId="beta"
					projects={projects}
					initialConfig={configB}
					onOpenChange={onOpenChange}
				/>,
			),
		);
		expect(document.body.textContent).toContain("Settings remain for Alpha");
		expect(document.getElementById("settings-category-heading")?.parentElement?.textContent).toContain(
			"only to Alpha",
		);
		expect(document.body.querySelector<HTMLInputElement>('input[type="radio"][value="shared"]')?.checked).toBe(true);
		expect(configTargetsMock.mock.calls.every(([id]) => id === "alpha")).toBe(true);
		await act(async () => findButtonByText(document.body, "Save changes")?.click());
		expect(saveMock).toHaveBeenCalledWith({ defaultUseWorktree: false });
		await act(async () =>
			root.render(<RuntimeSettingsDialog open={false} projectId="beta" onOpenChange={onOpenChange} />),
		);
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open
					projectId="beta"
					projects={projects}
					initialConfig={configB}
					onOpenChange={onOpenChange}
				/>,
			),
		);
		expect(configTargetsMock).toHaveBeenLastCalledWith("beta");
		await navigateTo("Task creation");
		expect(document.body.querySelector<HTMLTextAreaElement>("#runtime-settings-worktree-setup")?.value).toBe(
			"beta setup",
		);
	});

	it("resolves the locked project from the live registry through rename, removal, and unavailability", async () => {
		const config = createSavedConfig({ projectConfigPath: "/alpha/config.json", defaultUseWorktree: true });
		const props = { open: true, initialConfig: config, onOpenChange: vi.fn() };
		const beta = { id: "beta", name: "Beta", path: "/beta" };
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					{...props}
					projectId="alpha"
					projects={[{ id: "alpha", name: "Alpha", path: "/alpha" }, beta]}
				/>,
			),
		);
		await navigateTo("Task creation");
		await act(async () =>
			document.body.querySelector<HTMLInputElement>('input[type="radio"][value="shared"]')?.click(),
		);
		const renamed = { id: "alpha", name: "alpha-folder", displayName: "Renamed Alpha", path: "/renamed-alpha" };
		await act(async () =>
			root.render(<RuntimeSettingsDialog {...props} projectId="beta" projects={[renamed, beta]} />),
		);
		expect(document.getElementById("settings-category-heading")?.parentElement?.textContent).toContain(
			"only to Renamed Alpha",
		);
		expect(document.getElementById("settings-category-heading")?.parentElement?.textContent).toContain(
			"/renamed-alpha",
		);
		expect(document.body.querySelector<HTMLInputElement>('input[type="radio"][value="shared"]')?.checked).toBe(true);
		await act(async () => root.render(<RuntimeSettingsDialog {...props} projectId="beta" projects={[beta]} />));
		expect(document.body.textContent).toContain("Unknown project");
		expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("not registered");
		expect(findButtonByText(document.body, "Save changes")?.disabled).toBe(true);
		await navigateTo("Agents");
		expect(document.body.querySelector('[role="alert"]')?.closest("[hidden]")).toBeNull();
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					{...props}
					projectId="beta"
					projects={[{ ...renamed, availability: { status: "unavailable", reason: "missing" } }, beta]}
				/>,
			),
		);
		expect(document.body.querySelector('[role="alert"]')?.textContent).toContain("folder is unavailable");
		expect(findButtonByText(document.body, "Save changes")?.disabled).toBe(true);
		await act(async () =>
			root.render(<RuntimeSettingsDialog {...props} projectId="beta" projects={[renamed, beta]} />),
		);
		await navigateTo("Task creation");
		expect(document.body.querySelector<HTMLInputElement>('input[type="radio"][value="shared"]')?.checked).toBe(true);
		await act(async () => findButtonByText(document.body, "Save changes")?.click());
		expect(saveMock).toHaveBeenCalledWith(expect.objectContaining({ defaultUseWorktree: false }));
		expect(configTargetsMock.mock.calls.every(([id]) => id === "alpha")).toBe(true);
	});

	it("applies restored prompt shortcuts without replacing the pinned project or its draft", async () => {
		const project = { id: "alpha", name: "Alpha", path: "/alpha" };
		const config = createSavedConfig({
			projectConfigPath: "/alpha/config.json",
			worktreeSetupScript: "alpha setup",
			hiddenDefaultPromptShortcuts: ["Implement"],
			promptShortcuts: [{ label: "Custom", prompt: "Keep custom" }],
		});
		const props = { open: true, projectId: "alpha", projects: [project], onOpenChange: vi.fn() };
		fetchPromptConfigMock.mockResolvedValue(config);
		const restored = DEFAULT_PROMPT_SHORTCUTS.find((shortcut) => shortcut.label === "Implement")!;
		// The main form still has its old snapshot when the editor is reopened.
		restoreDefaultsMock.mockResolvedValueOnce(
			createSavedConfig({
				projectConfigPath: "/beta/config.json",
				worktreeSetupScript: "DO NOT ADOPT BETA",
				promptShortcuts: [restored],
			}),
		);
		await act(async () => root.render(<RuntimeSettingsDialog {...props} initialConfig={config} />));
		await navigateTo("Task creation");
		await act(async () =>
			document.body.querySelector<HTMLInputElement>('input[type="radio"][value="shared"]')?.click(),
		);
		await navigateTo("Prompt shortcuts");
		await act(async () => findButtonByText(document.body, "Restore defaults now…")?.click());
		await act(async () => findButtonByText(document.body, "Restore and save now")?.click());
		expect(refreshMock).toHaveBeenCalledOnce();
		expect(restoreDefaultsMock).toHaveBeenCalledWith(null, {
			promptShortcuts: [{ label: "Custom", prompt: "Keep custom" }],
			hiddenDefaultPromptShortcuts: [],
		});
		expect(findButtonByText(document.body, "Restore defaults now…")?.disabled).toBe(true);
		expect(document.activeElement?.textContent).toBe("Built-in prompt shortcuts");
		expect(document.activeElement?.closest('[role="dialog"]')).not.toBeNull();
		expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
		await act(async () => findButtonByText(document.body, "Manage prompt shortcuts")?.click());
		expect(document.querySelector<HTMLTextAreaElement>('textarea[name="prompt-shortcut-prompt-0"]')?.value).toBe(
			restored.prompt,
		);
		await act(async () =>
			findButtonByText(document.body, "Save")
				?.closest('[role="dialog"]')
				?.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')
				?.click(),
		);
		await navigateTo("Task creation");
		expect(document.body.querySelector<HTMLTextAreaElement>("#runtime-settings-worktree-setup")?.value).toBe(
			"alpha setup",
		);
		expect(document.body.querySelector<HTMLInputElement>('input[type="radio"][value="shared"]')?.checked).toBe(true);
		await act(async () => findButtonByText(document.body, "Save changes")?.click());
		expect(saveMock).toHaveBeenCalledWith({ defaultUseWorktree: false });
	});

	it.each([null, "removed"])("manages global prompt shortcuts from Settings with project %s", async (projectId) => {
		const onOpenChange = vi.fn();
		const onSaved = vi.fn();
		fetchPromptConfigMock.mockResolvedValue(
			createSavedConfig({ promptShortcuts: [{ label: "Docs", prompt: "Write docs" }] }),
		);
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open
					projectId={projectId}
					projects={[]}
					initialConfig={savedConfig}
					onOpenChange={onOpenChange}
					onSaved={onSaved}
				/>,
			),
		);
		await navigateTo("Terminal & editor");
		await act(async () => findSwitchByLabel(document.body, "Show generated worktrees")?.click());
		await navigateTo("Prompt shortcuts");
		const manage = findButtonByText(document.body, "Manage prompt shortcuts");
		expect(manage?.disabled).toBe(false);
		await act(async () => manage?.click());
		const prompt = document.querySelector<HTMLTextAreaElement>('textarea[name="prompt-shortcut-prompt-0"]');
		expect(prompt?.value).toBe("Write docs");
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(prompt, "Review docs");
			prompt?.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const savePrompt = findButtonByText(document.body, "Save");
		expect(fetchPromptConfigMock).toHaveBeenCalledWith(null);
		restoreDefaultsMock.mockRejectedValueOnce(new Error("Save failed"));
		await act(async () => savePrompt?.click());
		expect(prompt?.value).toBe("Review docs");
		expect(savePrompt?.disabled).toBe(false);
		expect(onSaved).not.toHaveBeenCalled();
		await act(async () => savePrompt?.click());
		await vi.waitFor(() => expect(document.activeElement).toBe(manage));
		await act(async () => manage?.click());
		expect(document.querySelector<HTMLTextAreaElement>('textarea[name="prompt-shortcut-prompt-0"]')?.value).toBe(
			"Review docs",
		);
		expect(restoreDefaultsMock).toHaveBeenCalledTimes(2);
		expect(restoreDefaultsMock).toHaveBeenCalledWith(null, {
			promptShortcuts: [{ label: "Docs", prompt: "Review docs" }],
			hiddenDefaultPromptShortcuts: [],
		});
		expect(onSaved).toHaveBeenCalledOnce();
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(saveMock).not.toHaveBeenCalled();
		if (projectId === null) expect(document.body.textContent).toContain("Unsaved changes: All projects");
	});

	it("does not reopen prompt editing against stale project config when the global config fails to load", async () => {
		const initialConfig = createSavedConfig({
			promptShortcuts: [{ label: "Docs", prompt: "Older project snapshot" }],
		});
		const latestConfig = createSavedConfig({ promptShortcuts: [{ label: "Docs", prompt: "Latest saved draft" }] });
		fetchPromptConfigMock.mockResolvedValueOnce(initialConfig).mockRejectedValueOnce(new Error("Read failed"));
		fetchPromptConfigMock.mockResolvedValue(latestConfig);
		const draw = (open: boolean) =>
			act(async () =>
				root.render(
					<RuntimeSettingsDialog
						open={open}
						projectId="project-1"
						initialConfig={initialConfig}
						onOpenChange={() => {}}
					/>,
				),
			);
		await draw(true);
		await navigateTo("Prompt shortcuts");
		expect(findButtonByText(document.body, "Manage prompt shortcuts")?.disabled).toBe(false);
		await draw(false);
		await draw(true);
		await navigateTo("Prompt shortcuts");
		const manage = findButtonByText(document.body, "Manage prompt shortcuts");
		expect(manage?.disabled).toBe(true);
		expect(document.getElementById("settings-page-prompt-shortcuts")?.textContent).toContain(
			"Could not load prompt shortcuts.",
		);
		await act(async () => findButtonByText(document.body, "Retry loading prompt shortcuts")?.click());
		await act(async () => manage?.click());
		expect(document.querySelector<HTMLTextAreaElement>('textarea[name="prompt-shortcut-prompt-0"]')?.value).toBe(
			"Latest saved draft",
		);
	});

	it("opens Diagnostics from Settings without saving or closing the Settings draft", async () => {
		const onOpenDiagnostics = vi.fn();
		const onOpenChange = vi.fn();
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open
					projectId={null}
					initialConfig={savedConfig}
					onOpenChange={onOpenChange}
					onOpenDiagnostics={onOpenDiagnostics}
				/>,
			),
		);
		await navigateTo("Terminal & editor");
		await act(async () => findSwitchByLabel(document.body, "Show generated worktrees")?.click());
		await navigateTo("Diagnostics & AI setup");
		const opener = findButtonByText(document.body, "Open Diagnostics");
		await act(async () => opener?.click());
		expect(onOpenDiagnostics).toHaveBeenCalledWith(opener);
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(saveMock).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("Unsaved changes: All projects");
	});

	it("restores global prompt defaults without a project only after confirmation and preserves custom prompts", async () => {
		const onSaved = vi.fn();
		fetchPromptConfigMock.mockResolvedValue(
			createSavedConfig({
				promptShortcuts: [
					{ label: "Implement", prompt: "Customized built-in" },
					{ label: "Commit", prompt: "Preserve my commit prompt" },
					{ label: "My custom prompt", prompt: "Preserve me" },
				],
				hiddenDefaultPromptShortcuts: ["Squash Merge"],
			}),
		);
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open
					projectId={null}
					initialConfig={savedConfig}
					onOpenChange={() => {}}
					onSaved={onSaved}
				/>,
			),
		);
		await navigateTo("Terminal & editor");
		await act(async () => findSwitchByLabel(document.body, "Show generated worktrees")?.click());
		await navigateTo("Prompt shortcuts");
		await act(async () => findButtonByText(document.body, "Restore defaults now…")?.click());
		expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull();
		expect(restoreDefaultsMock).not.toHaveBeenCalled();
		const confirmation = document.body.querySelector('[role="alertdialog"]')!;
		expect(confirmation.textContent).toContain("Squash Merge, Implement");
		expect(confirmation.textContent).not.toContain("Commit");
		await act(async () => findButtonByText(confirmation, "Cancel")?.click());
		expect(restoreDefaultsMock).not.toHaveBeenCalled();
		await act(async () => findButtonByText(document.body, "Restore defaults now…")?.click());
		await act(async () => findButtonByText(document.body, "Restore and save now")?.click());
		expect(restoreDefaultsMock).toHaveBeenCalledWith(null, {
			promptShortcuts: [
				{ label: "Commit", prompt: "Preserve my commit prompt" },
				{ label: "My custom prompt", prompt: "Preserve me" },
			],
			hiddenDefaultPromptShortcuts: [],
		});
		expect(saveMock).not.toHaveBeenCalled();
		expect(onSaved).toHaveBeenCalledOnce();
		expect(refreshMock).toHaveBeenCalledOnce();
		expect(document.body.textContent).toContain("Unsaved changes: All projects");
		await act(async () => findButtonByText(document.body, "Save changes")?.click());
		expect(saveMock).toHaveBeenCalledWith(expect.objectContaining({ showGeneratedWorktrees: true }));
		expect(saveMock.mock.calls[0]?.[0]).not.toHaveProperty("shortcuts");
	});

	it("does not offer restoration for a retired built-in or a custom shortcut named Commit", async () => {
		fetchPromptConfigMock.mockResolvedValue(
			createSavedConfig({
				hiddenDefaultPromptShortcuts: ["Commit"],
				promptShortcuts: [{ label: "Commit", prompt: "My custom commit prompt" }],
			}),
		);
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog open projectId={null} initialConfig={savedConfig} onOpenChange={() => {}} />,
			),
		);
		await navigateTo("Prompt shortcuts");
		expect(findButtonByText(document.body, "Restore defaults now…")?.disabled).toBe(true);
		expect(document.body.textContent).toContain("Review or edit the draft, then press Enter to send.");
	});

	it("keeps restoration errors actionable without closing the confirmation", async () => {
		fetchPromptConfigMock.mockResolvedValue(createSavedConfig({ hiddenDefaultPromptShortcuts: ["Implement"] }));
		restoreDefaultsMock.mockRejectedValueOnce(new Error("Disk is read-only"));
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog open projectId={null} initialConfig={savedConfig} onOpenChange={() => {}} />,
			),
		);
		await navigateTo("Prompt shortcuts");
		await act(async () => findButtonByText(document.body, "Restore defaults now…")?.click());
		await act(async () => findButtonByText(document.body, "Restore and save now")?.click());
		expect(document.body.querySelector('[role="alertdialog"] [role="alert"]')?.textContent).toContain(
			"Disk is read-only",
		);
		expect(findButtonByText(document.body, "Restore and save now")?.disabled).toBe(false);
	});

	it("loads and saves the project task-isolation default", async () => {
		saveMock.mockClear();
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open
					projectId="project-1"
					initialConfig={createSavedConfig({
						projectConfigPath: "/tmp/project/config.json",
						defaultUseWorktree: false,
					})}
					onOpenChange={() => {}}
				/>,
			);
		});
		await navigateTo("Task creation");
		const shared = document.body.querySelector<HTMLInputElement>('input[type="radio"][value="shared"]');
		const isolated = document.body.querySelector<HTMLInputElement>('input[type="radio"][value="isolated"]');
		expect(shared?.checked).toBe(true);
		expect(isolated?.disabled).toBe(false);
		await act(async () => isolated?.click());
		expect(isolated?.checked).toBe(true);
		await act(async () => {
			findButtonByText(document.body, "Save changes")?.click();
		});
		expect(saveMock).toHaveBeenCalledWith(expect.objectContaining({ defaultUseWorktree: true }));
	});

	it("loads, edits, and saves the project worktree setup script", async () => {
		saveMock.mockClear();
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					projectId="project-1"
					initialConfig={createSavedConfig({
						projectConfigPath: "/tmp/project/config.json",
						worktreeSetupScript: "npm ci",
					})}
					onOpenChange={() => {}}
				/>,
			);
		});
		await navigateTo("Task creation");
		const input = document.body.querySelector<HTMLTextAreaElement>("#runtime-settings-worktree-setup");
		expect(input?.value).toBe("npm ci");
		expect(input?.disabled).toBe(false);
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
				input,
				"npm ci\nnpm run build",
			);
			input?.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const saveButton = findButtonByText(document.body, "Save changes");
		expect(saveButton?.disabled).toBe(false);
		await act(async () => {
			saveButton?.click();
		});
		expect(saveMock).toHaveBeenCalledWith(expect.objectContaining({ worktreeSetupScript: "npm ci\nnpm run build" }));
	});

	it("disables worktree setup without a selected project", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog open={true} projectId={null} initialConfig={savedConfig} onOpenChange={() => {}} />,
			);
		});
		await navigateTo("Task creation");
		expect(document.body.querySelector("#settings-page-task-creation")?.textContent).toContain("No project selected");
		expect(document.body.querySelector("#runtime-settings-worktree-setup")).toBeNull();
		expect(document.querySelector('#settings-page-task-creation input[type="radio"]')).toBeNull();
	});

	it("does not render support actions inside settings", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					projectId={"project-1"}
					initialConfig={savedConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		expect(findButtonByText(document.body, "Send feedback")).toBeNull();
		expect(findButtonByText(document.body, "Report issue")).toBeNull();
	});

	it("omits conversation summary controls and keeps saved-login guidance for AI helpers", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					projectId="project-1"
					initialConfig={savedConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		await navigateTo("Diagnostics & AI setup");
		expect(document.body.querySelector("#runtime-settings-summary-display")).toBeNull();
		expect(document.body.querySelector("#runtime-settings-llm-summary-polish")).toBeNull();
		expect(document.body.textContent).not.toContain("Conversation summaries");
		expect(document.body.textContent).not.toContain("Polish summaries with AI");
		expect(document.body.textContent).toContain("Titles, branch names, and commit messages");
		expect(document.body.textContent).toContain("saved Codex/ChatGPT login first");
		expect(document.body.textContent).toContain("saved Claude Code login");
	});

	it("keeps harness selection out of settings and keeps worktree context tuning", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					projectId={"project-1"}
					initialConfig={createSavedConfig({
						agents: [createTestAgentDef("claude"), createTestAgentDef("codex"), createTestAgentDef("pi")],
					})}
					onOpenChange={() => {}}
				/>,
			);
		});

		await navigateTo("Agents");
		const bodyText = document.getElementById("settings-page-agents")?.textContent ?? "";
		expect(bodyText).toContain("Launch defaults");
		expect(bodyText).toContain("checks the PATH");
		expect(bodyText).toContain("Choose a harness in the new task dialog");
		expect(bodyText).not.toContain("Cmd+Shift+D");
		expect(bodyText).toContain("Worktree context prompt");
		expect(bodyText).not.toContain("Claude row multiplier");
		expect(bodyText).not.toContain("OpenAI Codex");
		expect(bodyText).not.toContain("Pi support is experimental");
		expect(bodyText).not.toContain("Allow agents to access the parent repo");
		expect(bodyText).not.toContain("Rogue writes can corrupt project state");
		expect(bodyText).not.toContain("These settings let agents escape their worktree sandbox");
		await navigateTo("Diagnostics & AI setup");
		expect(document.getElementById("settings-page-diagnostics")?.textContent).not.toContain("Cmd+Shift+D");
	});

	it("groups Claude, Codex, and Pi launch permissions in collapsible subsections and drops legacy toggles on save", async () => {
		saveMock.mockReset();
		saveMock.mockResolvedValue(true);

		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					projectId={"project-1"}
					initialConfig={createSavedConfig()}
					onOpenChange={() => {}}
				/>,
			);
		});

		const claudeSectionButton = Array.from(document.body.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("Claude Code"),
		);
		expect(claudeSectionButton).toBeInstanceOf(HTMLButtonElement);
		expect(claudeSectionButton?.getAttribute("aria-expanded")).toBe("false");
		expect(document.body.textContent).toContain("New/restarted sessions only · Inherit Claude config");
		expect(findSwitchByLabel(document.body, "Fullscreen rendering")).toBeNull();

		await act(async () => {
			claudeSectionButton?.click();
		});

		const claudePermissionModeSelect = document.body.querySelector<HTMLSelectElement>(
			"#runtime-settings-claude-permission-mode",
		);
		expect(findSwitchByLabel(document.body, "Fullscreen rendering")).toBeNull();
		expect(claudePermissionModeSelect).toBeInstanceOf(HTMLSelectElement);
		expect(claudePermissionModeSelect?.value).toBe("inherit");
		expect(claudePermissionModeSelect?.labels?.[0]?.textContent).toBe("Launch permissions");
		expect(claudePermissionModeSelect?.getAttribute("aria-describedby")).toBe(
			"runtime-settings-claude-permission-help",
		);
		expect(claudeSectionButton?.getAttribute("aria-expanded")).toBe("true");
		expect(document.body.textContent).toContain("without a Quarterdeck override");

		await act(async () => {
			if (claudePermissionModeSelect) {
				claudePermissionModeSelect.value = "bypassPermissions";
				claudePermissionModeSelect.dispatchEvent(new Event("change", { bubbles: true }));
			}
		});
		expect(claudePermissionModeSelect?.value).toBe("bypassPermissions");
		expect(document.body.textContent).toContain("externally isolated environment");

		const codexSectionButton = Array.from(document.body.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("Codex"),
		);
		expect(codexSectionButton).toBeInstanceOf(HTMLButtonElement);
		expect(document.body.textContent).toContain("New/restarted sessions only · Inherit Codex config");
		await act(async () => {
			codexSectionButton?.click();
		});
		const approvalsReviewerSelect = document.body.querySelector<HTMLSelectElement>(
			"#runtime-settings-codex-approvals-reviewer",
		);
		expect(approvalsReviewerSelect).toBeInstanceOf(HTMLSelectElement);
		expect(approvalsReviewerSelect?.value).toBe("inherit");
		expect(document.body.textContent).toContain("without a Quarterdeck override");
		await act(async () => {
			if (approvalsReviewerSelect) {
				approvalsReviewerSelect.value = "auto_review";
				approvalsReviewerSelect.dispatchEvent(new Event("change", { bubbles: true }));
			}
		});
		expect(approvalsReviewerSelect?.value).toBe("auto_review");
		expect(document.body.textContent).toContain("--approve-for-me");
		expect(document.body.textContent).toContain("workspace-write sandbox");
		await act(async () => {
			if (approvalsReviewerSelect) {
				approvalsReviewerSelect.value = "dangerously_bypass";
				approvalsReviewerSelect.dispatchEvent(new Event("change", { bubbles: true }));
			}
		});
		expect(approvalsReviewerSelect?.value).toBe("dangerously_bypass");
		const warning = document.getElementById(approvalsReviewerSelect?.getAttribute("aria-describedby") ?? "");
		expect(warning?.textContent).toContain("--dangerously-bypass-approvals-and-sandbox");
		expect(warning?.textContent).toContain("without confirmation prompts or Codex sandboxing");

		const piSectionButton = Array.from(document.body.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("Native Pi execution"),
		);
		expect(piSectionButton).toBeInstanceOf(HTMLButtonElement);
		await act(async () => {
			piSectionButton?.click();
		});
		expect(findSwitchByLabel(document.body, "Require tool approvals")).toBeNull();
		expect(document.body.textContent).toContain("Pi runs with its native tool and extension behavior");

		const saveButton = findButtonByText(document.body, "Save changes");
		await act(async () => {
			saveButton?.click();
		});
		expect(saveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				claudeLaunchPermissionMode: "bypassPermissions",
				codexApprovalsReviewer: "dangerously_bypass",
			}),
		);
		expect(saveMock.mock.calls[0]?.[0]).not.toHaveProperty("piToolApprovalsEnabled");
		expect(saveMock.mock.calls[0]?.[0]).not.toHaveProperty("statuslineEnabled");
	});

	it("shows optional helper setup guidance when LLM is not configured", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					projectId={"project-1"}
					initialConfig={createSavedConfig({ llmConfigured: false })}
					onOpenChange={() => {}}
				/>,
			);
		});

		await navigateTo("Diagnostics & AI setup");
		const warningText = document.body.textContent;
		expect(warningText).toContain("QUARTERDECK_LLM_BASE_URL");
		expect(warningText).toContain("QUARTERDECK_LLM_API_KEY");
		expect(warningText).toContain("QUARTERDECK_LLM_MODEL");
		expect(warningText).toContain("saved Codex/ChatGPT login first");
		expect(warningText).toContain("saved Claude Code login");
	});

	it("does not show LLM warning when configured", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					projectId={"project-1"}
					initialConfig={createSavedConfig({ llmConfigured: true })}
					onOpenChange={() => {}}
				/>,
			);
		});

		await navigateTo("Diagnostics & AI setup");
		const warningText = document.body.textContent;
		expect(warningText).not.toContain("QUARTERDECK_LLM_BASE_URL");
	});

	it("calls the layout reset callback when reset layout is clicked", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					projectId={"project-1"}
					initialConfig={savedConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		await navigateTo("Troubleshooting");
		const resetButton = findButtonByText(document.body, "Reset this window's layout now");
		expect(resetButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			resetButton?.click();
		});

		expect(resetLayoutCustomizationsMock).toHaveBeenCalledTimes(1);
	});

	it("does not render the old terminal re-sync action in settings", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					projectId={"project-1"}
					initialConfig={savedConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		await navigateTo("Terminal & editor");
		expect(findButtonByText(document.body, "Reset window terminal rendering now")).toBeInstanceOf(HTMLButtonElement);
		expect(findButtonByText(document.body, "Re-sync terminal content")).toBeNull();
	});

	it("renders audible notification controls when dialog is open", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					projectId={"project-1"}
					initialConfig={savedConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		await navigateTo("Notifications");
		expect(document.body.textContent).toContain("Only when Quarterdeck is in the background");
		const eventLabel = document.querySelector('label[for="audible-notification-permission"]');
		expect(eventLabel?.compareDocumentPosition(document.getElementById("audible-notification-permission")!)).toBe(
			Node.DOCUMENT_POSITION_FOLLOWING,
		);
		// Master toggle — look for the "Notifications" heading and the switch.
		expect(document.body.textContent).toContain("Notifications");
		expect(document.body.textContent).toContain("Play sounds when tasks need attention");

		// Volume slider.
		const volumeSlider = document.body.querySelector('input[type="range"]');
		expect(volumeSlider).toBeInstanceOf(HTMLInputElement);

		// Both columns need the larger hit targets, especially the visually hidden mute labels.
		const events = document.querySelector(".settings-notification-events");
		for (const key of ["permission", "review", "failure"]) {
			for (const prefix of ["", "suppress-"]) {
				const id = `audible-notification-${prefix}${key}`;
				const checkbox = events?.querySelector<HTMLButtonElement>(`#${id}[role="checkbox"]`);
				expect(checkbox?.labels?.[0]?.textContent).toBeTruthy();
			}
		}

		// Test sound button.
		expect(findButtonByText(document.body, "Test sound now")).toBeInstanceOf(HTMLButtonElement);
	});

	it("disables per-event controls when master toggle is off", async () => {
		const configWithAudioOff: RuntimeConfigResponse = {
			...savedConfig,
			audibleNotificationsEnabled: false,
		};

		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					projectId={"project-1"}
					initialConfig={configWithAudioOff}
					onOpenChange={() => {}}
				/>,
			);
		});

		await navigateTo("Notifications");
		// Volume slider should be disabled.
		const volumeSlider = document.body.querySelector('input[type="range"]') as HTMLInputElement;
		expect(volumeSlider.disabled).toBe(true);

		// Event checkboxes should be disabled.
		for (const key of ["permission", "review", "failure"]) {
			const checkbox = document.getElementById(`audible-notification-${key}`) as HTMLButtonElement;
			expect(checkbox.dataset.disabled).toBeDefined();
		}

		// Test sound button should be disabled.
		const testButton = findButtonByText(document.body, "Test sound now")!;
		expect(testButton.disabled).toBe(true);
	});

	it("saves audible settings without resubmitting legacy summary settings", async () => {
		saveMock.mockReset();
		saveMock.mockResolvedValue(true);
		const legacyConfig = {
			...savedConfig,
			showSummaryOnCards: true,
			showSummaryOnHover: true,
			llmSummaryPolishEnabled: true,
		};

		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					projectId={"project-1"}
					initialConfig={legacyConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		await navigateTo("Notifications");
		// Toggle the labelled master switch to create a change.
		const audibleSwitch = findSwitchByLabel(document.body, "Play sounds when tasks need attention");
		expect(audibleSwitch).toBeDefined();
		await act(async () => {
			audibleSwitch!.click();
		});

		// Click save.
		const saveButton = findButtonByText(document.body, "Save changes");
		expect(saveButton).toBeInstanceOf(HTMLButtonElement);
		await act(async () => {
			saveButton!.click();
		});

		expect(saveMock).toHaveBeenCalledTimes(1);
		const payload = saveMock.mock.calls[0]?.[0];
		if (!payload) throw new Error("Expected a runtime config save payload.");
		expect(payload).not.toHaveProperty("showSummaryOnCards");
		expect(payload).not.toHaveProperty("showSummaryOnHover");
		expect(payload).not.toHaveProperty("llmSummaryPolishEnabled");
		expect(payload).toEqual({ audibleNotificationsEnabled: false });
	});

	it.each([false, true])("saves the app-wide generated-worktrees preference from %s", async (initial) => {
		saveMock.mockReset();
		saveMock.mockResolvedValue(true);
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open
					projectId="project-1"
					initialConfig={createSavedConfig({ showGeneratedWorktrees: initial })}
					onOpenChange={() => {}}
				/>,
			);
		});

		await navigateTo("Terminal & editor");
		const control = findSwitchByLabel(document.body, "Show generated worktrees");
		expect(control?.getAttribute("data-state")).toBe(initial ? "checked" : "unchecked");
		const saveButton = findButtonByText(document.body, "Save changes");
		expect(saveButton?.disabled).toBe(true);
		await act(async () => control!.click());
		expect(saveButton?.disabled).toBe(false);
		await act(async () => saveButton!.click());
		expect(saveMock).toHaveBeenCalledWith(expect.objectContaining({ showGeneratedWorktrees: !initial }));
	});

	it.each([false, true])("saves the global branch folder preference from %s without a project", async (initial) => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open
					projectId={null}
					initialConfig={createSavedConfig({ groupBranchesByFolder: initial })}
					onOpenChange={() => {}}
				/>,
			);
		});
		await navigateTo("Git branches");
		expect(document.getElementById("settings-page-branches")?.textContent).toContain("Group branches by folder");
		const control = findSwitchByLabel(document.body, "Group branches by folder");
		expect(control?.getAttribute("data-state")).toBe(initial ? "checked" : "unchecked");
		const saveButton = findButtonByText(document.body, "Save changes");
		expect(saveButton?.disabled).toBe(true);
		await act(async () => control!.click());
		expect(saveButton?.disabled).toBe(false);
		expect(document.getElementById("settings-unsaved-changes")?.textContent).toContain("All projects");
		await act(async () => saveButton!.click());
		expect(saveMock).toHaveBeenCalledWith(expect.objectContaining({ groupBranchesByFolder: !initial }));
		expect(saveMock.mock.calls[0]?.[0]).not.toHaveProperty("defaultUseWorktree");
	});

	it("defaults branch folders off for older runtimes, reverts dirty state, and discards cancelled drafts on reopen", async () => {
		const olderConfig = createSavedConfig();
		Reflect.deleteProperty(olderConfig, "groupBranchesByFolder");
		const onOpenChange = vi.fn();
		const renderDialog = (open: boolean) =>
			root.render(
				<RuntimeSettingsDialog
					open={open}
					projectId={null}
					initialConfig={olderConfig}
					onOpenChange={onOpenChange}
				/>,
			);
		await act(async () => renderDialog(true));
		await navigateTo("Git branches");
		const control = findSwitchByLabel(document.body, "Group branches by folder");
		const saveButton = findButtonByText(document.body, "Save changes");
		expect(control?.getAttribute("data-state")).toBe("unchecked");
		await act(async () => control!.click());
		expect(saveButton?.disabled).toBe(false);
		await act(async () => control!.click());
		expect(saveButton?.disabled).toBe(true);
		await act(async () => control!.click());
		await act(async () => findButtonByText(document.body, "Cancel")!.click());
		expect(onOpenChange).toHaveBeenCalledWith(false);
		expect(saveMock).not.toHaveBeenCalled();
		await act(async () => renderDialog(false));
		await act(async () => renderDialog(true));
		await navigateTo("Git branches");
		expect(findSwitchByLabel(document.body, "Group branches by folder")?.getAttribute("data-state")).toBe(
			"unchecked",
		);
		expect(findButtonByText(document.body, "Save changes")?.disabled).toBe(true);
	});

	it("includes file editor autosave mode in save payload", async () => {
		saveMock.mockReset();
		saveMock.mockResolvedValue(true);

		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					projectId={"project-1"}
					initialConfig={savedConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		await navigateTo("Terminal & editor");
		const autosaveSelect = document.getElementById("runtime-settings-file-editor-autosave") as HTMLSelectElement;
		expect(autosaveSelect).toBeInstanceOf(HTMLSelectElement);
		expect(autosaveSelect.labels).toHaveLength(1);
		const label = autosaveSelect.labels?.[0];
		expect(label?.textContent).toBe("File editor autosave");
		const help = document.getElementById(autosaveSelect.getAttribute("aria-describedby") ?? "");
		expect(label?.nextElementSibling).toBe(help);
		expect(help?.textContent).toContain("Manual save remains available");
		expect(autosaveSelect.closest(".kb-floating-field")).toBeNull();
		autosaveSelect.focus();
		expect(document.activeElement).toBe(autosaveSelect);
		await act(async () => {
			autosaveSelect.value = "focus";
			autosaveSelect.dispatchEvent(new Event("change", { bubbles: true }));
		});

		const saveButton = findButtonByText(document.body, "Save changes");
		expect(saveButton).toBeInstanceOf(HTMLButtonElement);
		await act(async () => {
			saveButton!.click();
		});

		expect(saveMock).toHaveBeenCalledTimes(1);
		const payload = saveMock.mock.calls[0]?.[0];
		if (!payload) throw new Error("Expected a runtime config save payload.");
		expect(payload.fileEditorAutosaveMode).toBe("focus");
	});

	it("opts into code navigation and saves structured language server edits", async () => {
		saveMock.mockReset();
		saveMock.mockResolvedValue(true);
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog open projectId="project-1" initialConfig={savedConfig} onOpenChange={() => {}} />,
			);
		});

		await navigateTo("Code navigation");
		const enabled = findSwitchByLabel(document.body, "Enable code navigation");
		expect(enabled?.getAttribute("data-state")).toBe("unchecked");
		await act(async () => {
			enabled?.click();
		});
		const section = document.body.querySelector('[aria-labelledby="code-navigation-settings-heading"]')!;
		await act(async () => {
			findButtonByText(section, "Edit")?.click();
		});
		const executableLabel = Array.from(document.body.querySelectorAll("label")).find(
			(label) => label.textContent?.trim() === "Executable",
		);
		const executable = executableLabel?.control;
		expect(executable).toBeInstanceOf(HTMLInputElement);
		expect(executableLabel?.classList.contains("kb-floating-label")).toBe(true);
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
				executable,
				"/tools/custom language server",
			);
			executable?.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			findButtonByText(document.body, "Apply server")?.click();
		});
		await act(async () => {
			findButtonByText(document.body, "Save changes")?.click();
		});
		expect(saveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				codeNavigationEnabled: true,
				lspServers: [expect.objectContaining({ command: "/tools/custom language server", args: ["--stdio"] })],
			}),
		);
	});

	it("syncs audible settings from loaded config", async () => {
		const customConfig: RuntimeConfigResponse = {
			...savedConfig,
			audibleNotificationsEnabled: false,
			audibleNotificationVolume: 0.3,
			audibleNotificationEvents: { permission: false, review: true, failure: false },
		};

		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					projectId={"project-1"}
					initialConfig={customConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		await navigateTo("Notifications");
		// Volume should show 30%.
		const volumeSlider = document.body.querySelector('input[type="range"]') as HTMLInputElement;
		expect(volumeSlider.value).toBe("30");

		// Permission and failure checkboxes should be unchecked.
		const permissionCheckbox = document.getElementById("audible-notification-permission") as HTMLButtonElement;
		expect(permissionCheckbox.dataset.state).toBe("unchecked");

		const reviewCheckbox = document.getElementById("audible-notification-review") as HTMLButtonElement;
		expect(reviewCheckbox.dataset.state).toBe("checked");

		const failureCheckbox = document.getElementById("audible-notification-failure") as HTMLButtonElement;
		expect(failureCheckbox.dataset.state).toBe("unchecked");
	});
});
