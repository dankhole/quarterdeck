import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { writeDesktopEnvironmentPreferences } from "../../desktop/src/environment-preferences";
import { UiPreferencesStore } from "../../src/config/ui-preferences-store";
import { isFileSystemPathWithin } from "../../src/core/path-comparison";
import type { DesktopLabDriver } from "./desktop-driver";
import {
	readDesktopEnvironment,
	readEnvironmentGeneration,
	refreshDesktopEnvironment,
} from "./desktop-environment-settings";
import type { DesktopLabFixture } from "./desktop-fixture";
import {
	captureDesktopCssScreenshot,
	mainWindowViewports,
	withDesktopCssViewport,
} from "./desktop-main-window-viewports";
import { writeJsonAtomic } from "./paths";

const LAST_TASK_AGENT = "quarterdeck.task-create-last-agent-id";
const SETUP_AGENT = "codex";
const REMEMBERED_AGENT = "pi";

export interface DesktopAgentDiscoveryRecoverySeed {
	restoreLaunchers(): Promise<void>;
}

function openUiPreferences(stateHome: string): UiPreferencesStore {
	return new UiPreferencesStore(join(stateHome, "ui-preferences.json"));
}

export async function prepareDesktopAgentDiscoveryRecovery(
	fixture: DesktopLabFixture,
): Promise<DesktopAgentDiscoveryRecoverySeed> {
	const { tempRoot, stateHome, userDataPath } = fixture.config;
	if (
		fixture.manifest.agent.mode !== "fake" ||
		!isFileSystemPathWithin(tempRoot, stateHome) ||
		!isFileSystemPathWithin(tempRoot, userDataPath)
	) {
		throw new Error("Agent discovery recovery must seed a private fake desktop fixture.");
	}
	await openUiPreferences(stateHome).patch({
		mode: "patch",
		values: {
			"quarterdeck.onboarding.dialog.shown": true,
			"quarterdeck.onboarding.tips.dismissed": true,
			[LAST_TASK_AGENT]: REMEMBERED_AGENT,
		},
	});
	await writeDesktopEnvironmentPreferences(userDataPath, {
		version: 1,
		importLoginShellEnvironment: false,
		extraExecutableDirectories: [],
	});

	// Start with no runnable agents. Keep a failing shim on PATH so an installed
	// host provider can't fill in for a missing fixture executable. The ordinary
	// fake fixture already blocks Claude and saves Codex as the setup choice.
	const launchers = [SETUP_AGENT, REMEMBERED_AGENT].map((agent) => ({
		active: join(tempRoot, "bin", agent),
		staged: join(tempRoot, "bin", `${agent}.recovery-staged`),
	}));
	for (const { active, staged } of launchers) {
		await rename(active, staged);
		await writeFile(active, "#!/bin/sh\nexit 1\n", { encoding: "utf8", mode: 0o755, flag: "wx" });
	}
	return {
		async restoreLaunchers() {
			// Replace each shim atomically, even if a probe is already in flight.
			for (const { active, staged } of launchers) await rename(staged, active);
		},
	};
}

async function assertSavedAgentChoices(stateHome: string) {
	const { selectedAgentId } = JSON.parse(await readFile(join(stateHome, "config.json"), "utf8")) as {
		selectedAgentId?: unknown;
	};
	const prefs = await openUiPreferences(stateHome).read();
	const newTaskAgentId = prefs.values[LAST_TASK_AGENT];
	if (selectedAgentId !== SETUP_AGENT || newTaskAgentId !== REMEMBERED_AGENT)
		throw new Error("Recovery changed the saved Codex setup choice or remembered Pi choice for new tasks.");
	return { selectedAgentId, newTaskAgentId };
}

async function assertShellImportDisabled(page: Page): Promise<void> {
	const snapshot = await readDesktopEnvironment(page);
	if (
		snapshot.ownership !== "owned" ||
		snapshot.source !== "inherited" ||
		snapshot.preferences?.importLoginShellEnvironment !== false ||
		snapshot.appliedImportLoginShellEnvironment !== false
	) {
		throw new Error("Agent discovery recovery requires an owned runtime with login-shell import disabled.");
	}
}

async function assertOnboardingDidNotReopen(page: Page): Promise<void> {
	if (await page.getByRole("dialog", { name: "Get started", exact: true }).isVisible())
		throw new Error("Agent discovery failure reopened completed onboarding.");
}

async function assertPiReadyInNewTaskPicker(page: Page): Promise<void> {
	await page.getByRole("button", { name: "Create task", exact: true }).first().click();
	const dialog = page.getByRole("dialog", { name: "New task", exact: true });
	const harness = dialog.getByRole("button", { name: "Task harness", exact: true });
	await harness.filter({ hasText: /^Pi$/u }).click();
	const menu = dialog.getByRole("menu", { name: "Task harness", exact: true });
	// Check actionability without changing the selection or starting a task.
	await menu.getByRole("menuitem", { name: /^Pi(?:\s|$)/u }).click({ trial: true });
	await page.keyboard.press("Escape");
	await menu.waitFor({ state: "hidden" });
	if (await dialog.isVisible()) await dialog.getByRole("button", { name: "Close dialog", exact: true }).click();
	await dialog.waitFor({ state: "hidden" });
}

export async function exerciseDesktopAgentDiscoveryRecovery(
	page: Page,
	driver: DesktopLabDriver,
	seed: DesktopAgentDiscoveryRecoverySeed,
): Promise<void> {
	const unavailable = page.getByRole("button", { name: "Pi unavailable", exact: true });
	const { stateHome } = driver.fixture.config;
	await assertOnboardingDidNotReopen(page);
	await unavailable.waitFor({ state: "visible" });
	await assertOnboardingDidNotReopen(page);
	await assertSavedAgentChoices(stateHome);
	const capture = (surface: string) =>
		withDesktopCssViewport(page, async (set) => {
			for (const viewport of Object.values(mainWindowViewports)) {
				await set(viewport);
				await captureDesktopCssScreenshot(
					page,
					join(driver.fixture.manifest.artifactDir, `${surface}-${viewport.width}.png`),
					viewport,
				);
			}
		});
	await capture("bar");
	await unavailable.click();
	const settings = page.getByRole("dialog", { name: "Settings", exact: true });
	await settings.getByRole("heading", { name: "Runtime environment", exact: true }).waitFor();
	const discovery = settings.getByRole("region", { name: "Executable discovery", exact: true });
	await discovery.getByText("Pi is still your saved choice for new tasks.", { exact: true }).waitFor();
	await assertShellImportDisabled(page);
	await discovery.getByText("Pi Check failed", { exact: true }).waitFor();
	await capture("settings");
	await driver.inspect("agent-discovery-unavailable");

	await seed.restoreLaunchers();
	const initialGeneration = await readEnvironmentGeneration(page);
	await discovery.getByRole("button", { name: "Check agents again", exact: true }).click();
	await discovery.getByText("Pi Ready", { exact: true }).waitFor();
	if (!initialGeneration || initialGeneration !== (await readEnvironmentGeneration(page)))
		throw new Error("Rechecking agents restarted the runtime.");
	const generations = await refreshDesktopEnvironment(page, settings);
	await assertShellImportDisabled(page);
	await assertOnboardingDidNotReopen(page);
	await assertPiReadyInNewTaskPicker(page);
	await unavailable.waitFor({ state: "hidden" });
	await assertOnboardingDidNotReopen(page);
	const savedChoices = await assertSavedAgentChoices(stateHome);
	await writeJsonAtomic(join(driver.fixture.manifest.artifactDir, "agent-discovery-recovery.json"), {
		generations,
		savedChoices,
	});
}
