import type { Locator, Page } from "playwright-core";
import type { DesktopBridge } from "../../src/shared/desktop-bridge-contract";
import {
	type DesktopEnvironmentBridge,
	desktopEnvironmentSnapshotSchema,
} from "../../src/shared/desktop-environment-contract";
import type { DesktopLabDriver } from "./desktop-driver";
import { desktopSettingsButton, openDesktopSettings } from "./desktop-settings";

export async function readDesktopEnvironment(page: Page) {
	return desktopEnvironmentSnapshotSchema.parse(
		await page.evaluate(async () => {
			const bridge = Reflect.get(globalThis, "quarterdeckDesktopEnvironment") as
				| DesktopEnvironmentBridge
				| undefined;
			return (await bridge?.getSnapshot()) ?? null;
		}),
	);
}

async function waitForImportChoice(page: Page, enabled: boolean): Promise<void> {
	const checkbox = page.getByRole("checkbox", {
		name: "Import login-shell environment (saves immediately)",
		exact: true,
	});
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		if (
			(await readDesktopEnvironment(page)).preferences?.importLoginShellEnvironment === enabled &&
			(await checkbox.isEnabled()) &&
			(await checkbox.isChecked()) === enabled
		)
			return;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error("Desktop Settings did not persist the shell-import choice.");
}

export function readEnvironmentGeneration(page: Page) {
	return page.evaluate(() => {
		const bridge = Reflect.get(globalThis, "quarterdeckDesktop") as DesktopBridge | undefined;
		return bridge?.bootstrap.runtimeGeneration;
	});
}

/** The button must replace the runtime behind the same Electron page, not only close Settings. */
export async function refreshDesktopEnvironment(page: Page, settings: Locator) {
	const before = await readEnvironmentGeneration(page);
	if (!before) throw new Error("Environment refresh requires an admitted desktop document.");
	await settings.getByRole("button", { name: "Refresh environment now", exact: true }).click();
	await page.waitForFunction(
		(previous) => {
			const bridge = Reflect.get(globalThis, "quarterdeckDesktop") as DesktopBridge | undefined;
			return Boolean(bridge?.bootstrap.runtimeGeneration && bridge.bootstrap.runtimeGeneration !== previous);
		},
		before,
		{ timeout: 45_000, polling: 100 },
	);
	await desktopSettingsButton(page).waitFor({ state: "visible" });
	const after = await readEnvironmentGeneration(page);
	if (!after || after === before) throw new Error("Environment refresh did not retain the new runtime generation.");
	return { before, after };
}

/** Synthetic packaged proof of the real preload, native preference owner, and guarded refresh path. */
export async function exerciseDesktopEnvironmentSettings(page: Page, driver: DesktopLabDriver): Promise<void> {
	const initial = await readDesktopEnvironment(page);
	if (initial.ownership !== "owned" || initial.preferences?.importLoginShellEnvironment !== true)
		throw new Error("A new desktop fixture did not default to login-shell environment import.");

	const settings = page.getByRole("dialog", { name: "Settings", exact: true });
	const open = async (): Promise<void> => {
		await openDesktopSettings(page);
		await settings.getByRole("button", { name: "Runtime environment", exact: true }).click();
		await settings
			.getByRole("checkbox", { name: "Import login-shell environment (saves immediately)", exact: true })
			.waitFor();
	};
	await open();
	await waitForImportChoice(page, true);
	const checkbox = settings.getByRole("checkbox", {
		name: "Import login-shell environment (saves immediately)",
		exact: true,
	});
	await checkbox.click();
	await waitForImportChoice(page, false);
	await settings.getByRole("button", { name: "Cancel", exact: true }).click();
	await open();
	await waitForImportChoice(page, false);
	await checkbox.click();
	await waitForImportChoice(page, true);
	await driver.inspect("environment-settings-saved");

	await refreshDesktopEnvironment(page, settings);
	const refreshed = await readDesktopEnvironment(page);
	if (refreshed.ownership !== "owned" || refreshed.appliedImportLoginShellEnvironment !== true)
		throw new Error("Guarded desktop refresh did not apply the saved environment choice.");
	await driver.inspect("environment-settings-refreshed");
}
