import { expect, it } from "vitest";
import { mobileRequestSchema, mobileResponseSchema } from "../../../src/companion/mobile-protocol.js";
import { mobileCss, mobileHtml } from "../../../src/companion/mobile-shell.js";
import { APP_THEME_IDS } from "../../../src/core/app-themes.js";
import { APP_THEMES } from "../../../web-ui/src/theme/theme-catalog.js";

it("bundles shared palette roles and a pre-pairing fallback without desktop rules", () => {
	expect(mobileHtml).toContain('data-theme="mobile"');
	expect(mobileCss).not.toMatch(/@theme|\.cm-editor|\.xterm|@layer/);
	const locals = new Set(Array.from(mobileCss.matchAll(/(--[\w-]+)\s*:/g), (match) => match[1]));
	const references = Array.from(mobileCss.matchAll(/var\((--[\w-]+)/g), (match) => match[1]);
	expect(references.filter((name) => !locals.has(name))).toEqual([]);
	expect(mobileCss).toContain("--phone-canvas:var(--color-surface-0)");
	expect(mobileCss).toContain("--phone-action:var(--color-readable-action)");
	expect(APP_THEME_IDS).toEqual(APP_THEMES.map(({ id }) => id));
	for (const theme of APP_THEME_IDS) expect(mobileCss).toContain(`[data-theme-preview="${theme}"]`);
});

it("only accepts known theme IDs on desktop responses, never phone requests", () => {
	const projects = { kind: "projects", projects: [] };
	expect(mobileResponseSchema.safeParse(projects).success).toBe(true);
	for (const theme of APP_THEME_IDS) expect(mobileResponseSchema.safeParse({ ...projects, theme }).success).toBe(true);
	expect(mobileResponseSchema.safeParse({ ...projects, theme: "quarterdeck-deep" }).success).toBe(false);
	expect(mobileRequestSchema.safeParse({ kind: "projects", theme: "slate" }).success).toBe(false);
});
