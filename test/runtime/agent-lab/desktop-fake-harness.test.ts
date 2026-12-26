import type { Locator } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { selectDesktopFakeHarness } from "../../../scripts/agent-lab/desktop-fake-harness";

function harness(initial: string) {
	const verifySelection = vi.fn(async () => {});
	const trigger = {
		waitFor: vi.fn(async () => {}),
		filter: ({ hasText }: { hasText: RegExp }) => ({
			isVisible: async () => hasText.test(initial),
			waitFor: verifySelection,
		}),
		click: vi.fn(async () => {}),
	};
	const item = { click: vi.fn(async () => {}) };
	const menu = { getByRole: vi.fn((_role: string, _options: { name: RegExp }) => item) };
	const getByRole = vi.fn((role: string) => (role === "button" ? trigger : menu));
	return { dialog: { getByRole } as unknown as Locator, getByRole, trigger, menu, item, verifySelection };
}

describe("packaged fake task harness selection", () => {
	it.each([
		["OpenAI Codex", "codex"],
		["Pi", "pi"],
	] as const)("keeps the selected %s without opening or waiting for a transient menu", async (label, provider) => {
		const f = harness(label);
		await selectDesktopFakeHarness(f.dialog, provider);
		expect(f.getByRole).toHaveBeenCalledExactlyOnceWith("button", {
			name: "Task harness",
			exact: true,
			expanded: false,
		});
		expect(f.trigger.click).not.toHaveBeenCalled();
	});

	it.each([
		["OpenAI Codex", "pi", "Pi pi"],
		["Pi", "codex", "OpenAI Codex codex"],
	] as const)("switches from %s to %s and waits for the selected trigger", async (initial, provider, option) => {
		const f = harness(initial);
		await selectDesktopFakeHarness(f.dialog, provider);
		expect(f.trigger.click).toHaveBeenCalledExactlyOnceWith();
		expect(f.getByRole).toHaveBeenCalledWith("menu", { name: "Task harness", exact: true });
		expect(f.menu.getByRole).toHaveBeenCalledExactlyOnceWith("menuitem", { name: expect.any(RegExp) });
		expect(option).toMatch(f.menu.getByRole.mock.calls[0][1].name);
		expect(f.item.click).toHaveBeenCalledExactlyOnceWith();
		expect(f.verifySelection).toHaveBeenCalledExactlyOnceWith({ state: "visible" });
		expect(f.item.click).toHaveBeenCalledBefore(f.verifySelection);
	});

	it("does not accept a menu click without confirmation of the requested harness", async () => {
		const f = harness("OpenAI Codex");
		f.verifySelection.mockRejectedValueOnce(new Error("Pi was not selected"));
		await expect(selectDesktopFakeHarness(f.dialog, "pi")).rejects.toThrow("Pi was not selected");
	});
});
