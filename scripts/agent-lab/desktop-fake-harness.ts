import type { Locator } from "playwright-core";
import { getRuntimeAgentCatalogEntry } from "../../src/core/agent-catalog";

export async function selectDesktopFakeHarness(dialog: Locator, provider: "codex" | "pi"): Promise<void> {
	const agent = getRuntimeAgentCatalogEntry(provider);
	if (!agent) throw new Error(`Missing catalog entry for the ${provider} fake harness.`);
	const label = agent.label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

	// The accessible name is fixed; the collapsed button's text identifies the selected provider.
	const trigger = dialog.getByRole("button", { name: "Task harness", exact: true, expanded: false });
	await trigger.waitFor({ state: "visible" });
	const selected = trigger.filter({ hasText: new RegExp(`^${label}$`) });
	if (await selected.isVisible()) return;

	// Don't leave a transient menu open across a diagnostic checkpoint.
	await trigger.click();
	const menu = dialog.getByRole("menu", { name: "Task harness", exact: true });
	await menu.getByRole("menuitem", { name: new RegExp(`^${label}(?:\\s|$)`) }).click();
	await selected.waitFor({ state: "visible" });
}
