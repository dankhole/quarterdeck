import type { Locator } from "playwright-core";

type ObservedCardStatus = "idle" | "needs_input" | "review" | "running";

/** Match the exact status within an already-visible card, including its accessible name. */
export function desktopTaskCardStatus(card: Locator, status: ObservedCardStatus, label: string): Locator {
	return card.getByRole("img", { name: label, exact: true }).and(card.locator(`[data-task-status="${status}"]`));
}

export function waitForDesktopTaskReview(card: Locator): Promise<void> {
	// An open chat marks the result read. Its badge can then have no painted glyph,
	// but the status must still be exposed on that card to assistive technology.
	return desktopTaskCardStatus(card, "review", "Ready for review").waitFor({ state: "attached" });
}
