import type { Locator, Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { openDesktopPrimaryProject } from "../../../scripts/agent-lab/desktop-renderer-recovery";
import { dismissDesktopOnboarding, openDesktopSettings } from "../../../scripts/agent-lab/desktop-settings";

function fixture(onboardingVisible = false, projectsOpen = false) {
	let handler: ((locator: Locator) => Promise<void>) | undefined;
	const events: string[] = [];
	const close = vi.fn(async () => {
		onboardingVisible = false;
		events.push("onboarding closed");
	});
	const onboarding = {
		isVisible: async () => onboardingVisible,
		getByRole: vi.fn(() => ({ click: close })),
		waitFor: vi.fn(async () => {}),
	};
	const settings = {
		waitFor: vi.fn(async () => {
			events.push("settings dialog visible");
		}),
	};
	const button = {
		click: vi.fn(async () => {
			if (handler) await handler(onboarding as unknown as Locator);
			events.push("settings clicked");
		}),
	};
	const projects = {
		waitFor: vi.fn(async () => {}),
		getAttribute: vi.fn(async () => String(projectsOpen)),
		click: vi.fn(async () => {
			events.push("projects clicked");
			onboardingVisible = true;
		}),
	};
	const project = {
		click: vi.fn(async () => {
			if (onboardingVisible && handler) await handler(onboarding as unknown as Locator);
			if (onboardingVisible) throw new Error("Get started intercepts pointer events");
			events.push("project clicked");
		}),
	};
	const board = {
		click: vi.fn(async () => {
			events.push("board clicked");
		}),
		waitFor: vi.fn(async () => {
			events.push("board visible");
		}),
	};
	const page = {
		getByTestId: vi.fn(() => button),
		getByRole: vi.fn((_role: string, { name }: { name: string }) => {
			if (name === "Get started") return onboarding;
			if (name === "Projects") return projects;
			if (name === "Open project") return project;
			if (name === "Board") return board;
			return settings;
		}),
		locator: vi.fn(() => board),
		addLocatorHandler: vi.fn(async (_locator: Locator, callback: typeof handler) => {
			handler = callback;
		}),
		removeLocatorHandler: vi.fn(async () => {
			handler = undefined;
		}),
	};
	return {
		page: page as unknown as Page,
		calls: page,
		onboarding,
		button,
		settings,
		close,
		events,
		projects,
		project,
		board,
	};
}

describe("packaged Settings navigation", () => {
	it("finds the mounted toolbar by its test ID and handles onboarding that appears during the click", async () => {
		const f = fixture();
		await expect(openDesktopSettings(f.page)).resolves.toBe(f.settings);
		expect(f.calls.getByTestId).toHaveBeenCalledExactlyOnceWith("open-settings-button");
		expect(f.calls.getByRole.mock.calls).toEqual([
			["dialog", { name: "Get started", exact: true }],
			["dialog", { name: "Settings", exact: true }],
		]);
		expect(f.onboarding.getByRole).toHaveBeenCalledExactlyOnceWith("button", { name: "Close dialog", exact: true });
		expect(f.events).toEqual(["onboarding closed", "settings clicked", "settings dialog visible"]);
		expect(f.button.click).toHaveBeenCalledExactlyOnceWith(); // No forced click behind a modal.
		expect(f.settings.waitFor).toHaveBeenCalledExactlyOnceWith({ state: "visible" });
		expect(f.calls.removeLocatorHandler).toHaveBeenCalledExactlyOnceWith(f.onboarding);
	});

	it("leaves other modal blockers to normal click actionability and unregisters the handler on failure", async () => {
		const f = fixture();
		f.button.click.mockRejectedValueOnce(new Error("Unsaved files intercepts pointer events"));
		await expect(openDesktopSettings(f.page)).rejects.toThrow("Unsaved files intercepts pointer events");
		expect(f.close).not.toHaveBeenCalled();
		expect(f.settings.waitFor).not.toHaveBeenCalled();
		expect(f.calls.removeLocatorHandler).toHaveBeenCalledExactlyOnceWith(f.onboarding);
	});

	it("dismisses visible startup onboarding through its own close button", async () => {
		const f = fixture(true);
		await dismissDesktopOnboarding(f.page);
		await dismissDesktopOnboarding(f.page);
		expect(f.close).toHaveBeenCalledTimes(1);
		expect(f.onboarding.waitFor).toHaveBeenCalledExactlyOnceWith({ state: "hidden" });
	});
});

it("closes late onboarding between opening Projects and selecting the project", async () => {
	const f = fixture();
	await openDesktopPrimaryProject(f.page);
	expect(f.events).toEqual([
		"projects clicked",
		"onboarding closed",
		"project clicked",
		"board clicked",
		"board visible",
	]);
	expect(f.calls.getByRole.mock.calls).toEqual([
		["dialog", { name: "Get started", exact: true }],
		["button", { name: "Projects", exact: true, includeHidden: true }],
		["button", { name: "Open project", exact: true }],
		["button", { name: "Board", exact: true }],
	]);
	expect(f.projects.waitFor).toHaveBeenCalledExactlyOnceWith({ state: "visible" });
	expect(f.projects.getAttribute).toHaveBeenCalledExactlyOnceWith("aria-pressed");
	expect(f.projects.click).toHaveBeenCalledExactlyOnceWith();
	expect(f.project.click).toHaveBeenCalledExactlyOnceWith();
	expect(f.board.waitFor).toHaveBeenCalledExactlyOnceWith({ state: "visible" });
	expect(f.calls.removeLocatorHandler).toHaveBeenCalledExactlyOnceWith(f.onboarding);
});

it("selects the project without closing an already-open Projects panel", async () => {
	const f = fixture(false, true);
	await openDesktopPrimaryProject(f.page);
	expect(f.projects.click).not.toHaveBeenCalled();
	expect(f.events).toEqual(["project clicked", "board clicked", "board visible"]);
});
