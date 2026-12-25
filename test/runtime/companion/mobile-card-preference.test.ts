import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
	buildPhoneCardPreferenceJs,
	phoneCardStyleCss,
	phoneCardStyleHtml,
} from "../../../src/companion/mobile-card-preference.js";
import { mobileCss, mobileHtml } from "../../../src/companion/mobile-shell.js";
import { buildMobileUiJs } from "../../../src/companion/mobile-ui.js";

const key = "quarterdeck-phone-card-style-v1";

function mountPreference({
	stored = null,
	storage = { getItem: vi.fn(() => stored), setItem: vi.fn() },
	root = { dataset: {} as Record<string, string> },
	select = { value: "dock", onchange: null as null | (() => void) },
}: {
	stored?: string | null;
	storage?: { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void };
	root?: { dataset: Record<string, string> } | null;
	select?: { value: string; onchange: null | (() => void) } | null;
} = {}) {
	const document = {
		documentElement: root,
		getElementById: (id: string) => (id === "phone-card-style" ? select : null),
	};
	const window = { localStorage: storage };
	runInNewContext(`const byId = id => document.getElementById(id); ${buildPhoneCardPreferenceJs()}`, {
		document,
		window,
	});
	return { root, select, storage };
}

describe("phone card appearance preference", () => {
	it("renders one labeled native selector at the end of the scrollable Project pane", () => {
		expect(phoneCardStyleHtml).toMatch(
			/<label id="phone-card-style-control" for="phone-card-style">Card style\s*<select id="phone-card-style">/,
		);
		expect(phoneCardStyleHtml.match(/<option /g)).toHaveLength(2);
		expect(phoneCardStyleHtml).toContain('<option value="dock">Dock</option><option value="cast">Cast</option>');
		expect(mobileHtml.match(/id="phone-card-style"/g)).toHaveLength(1);
		expect(mobileHtml.indexOf('id="phone-card-style"')).toBeGreaterThan(mobileHtml.indexOf('id="conversation-list"'));
		expect(mobileHtml.indexOf('id="phone-card-style"')).toBeGreaterThan(mobileHtml.indexOf('id="open-trash"'));
		expect(mobileHtml).toContain(`${phoneCardStyleHtml}\n</div>\n<section id="task-detail"`);
		expect(phoneCardStyleCss).toContain("#phone-card-style-control {\n  display:flex");
		expect(phoneCardStyleCss).not.toContain("position:sticky");
		expect(phoneCardStyleCss).toContain("min-height:44px");
		expect(mobileCss).toContain(phoneCardStyleCss);
		expect(buildMobileUiJs()).toContain(buildPhoneCardPreferenceJs());
		expect(buildMobileUiJs()).toContain(
			"placePhoneCardStyleControl(!activityView.hidden ? activityView : !board.hidden ? board : null)",
		);
	});

	it("moves the same control only on pane changes, without resetting scroll or focus", () => {
		const inbox = { append: vi.fn(), scrollTop: 120 };
		const activity = { append: vi.fn(), scrollTop: 85 };
		const control = { parentElement: inbox, focus: vi.fn() };
		activity.append.mockImplementation(() => {
			control.parentElement = activity;
		});
		inbox.append.mockImplementation(() => {
			control.parentElement = inbox;
		});
		const select = { value: "dock" };
		const document = {
			documentElement: { dataset: {} },
			getElementById: (id: string) =>
				({ inbox, "phone-card-style-control": control, "phone-card-style": select })[
					id as "inbox" | "phone-card-style-control" | "phone-card-style"
				] ?? null,
		};
		const move = runInNewContext(
			`(() => { const byId = id => document.getElementById(id); ${buildPhoneCardPreferenceJs()} return placePhoneCardStyleControl; })()`,
			{ document, window: { localStorage: { getItem: () => null } } },
		) as (pane: typeof inbox | null) => void;
		move(inbox); // Project-only fallback retains the initial position.
		move(activity);
		move(activity); // A refresh must not reparent the focused select.
		move(null); // Neither pane is visible in a thread or during pairing.
		move(inbox);
		expect(activity.append).toHaveBeenCalledTimes(1);
		expect(inbox.append).toHaveBeenCalledTimes(1);
		expect(activity.append).toHaveBeenCalledWith(control);
		expect(inbox.append).toHaveBeenCalledWith(control);
		expect(control.focus).not.toHaveBeenCalled();
		expect([inbox.scrollTop, activity.scrollTop]).toEqual([120, 85]);
	});

	it("defaults to Dock, loads Cast and rejects invalid saved values", () => {
		for (const [stored, expected] of [
			[null, "dock"],
			["cast", "cast"],
			["bad", "dock"],
		] as const) {
			const page = mountPreference({ stored });
			expect(page.root?.dataset.phoneCardStyle).toBe(expected);
			expect(page.select?.value).toBe(expected);
			expect(page.storage.getItem).toHaveBeenCalledWith(key);
		}
	});

	it("applies changes immediately and persists only the validated style locally", () => {
		const page = mountPreference();
		if (!page.select) throw new Error("Missing select");
		page.select.value = "cast";
		page.select.onchange?.();
		expect(page.root?.dataset.phoneCardStyle).toBe("cast");
		expect(page.storage.setItem).toHaveBeenCalledWith(key, "cast");
		page.select.value = "invalid";
		page.select.onchange?.();
		expect(page.select.value).toBe("dock");
		expect(page.root?.dataset.phoneCardStyle).toBe("dock");
		expect(page.storage.setItem).toHaveBeenLastCalledWith(key, "dock");
	});

	it("works when storage is denied, or DOM doubles lack the selector or document root", () => {
		const denied = {
			getItem: vi.fn(() => {
				throw new Error("denied");
			}),
			setItem: vi.fn(() => {
				throw new Error("denied");
			}),
		};
		const page = mountPreference({ storage: denied });
		expect(page.root?.dataset.phoneCardStyle).toBe("dock");
		if (!page.select) throw new Error("Missing select");
		page.select.value = "cast";
		expect(() => page.select?.onchange?.()).not.toThrow();
		expect(page.root?.dataset.phoneCardStyle).toBe("cast");
		expect(() => mountPreference({ root: null, select: null, storage: denied })).not.toThrow();
	});
});
