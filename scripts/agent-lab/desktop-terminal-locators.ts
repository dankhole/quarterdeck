import type { Page } from "playwright-core";

export function agentTerminalInput(page: Page) {
	return page
		.getByRole("region", { name: "Agent terminal", exact: true })
		.getByRole("textbox", { name: "Terminal input", exact: true });
}

export function shellTerminalRegion(page: Page, surface: "home" | "detail") {
	return page.getByRole("region", { name: surface === "home" ? "Home terminal" : "Task terminals", exact: true });
}
