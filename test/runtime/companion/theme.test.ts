import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { mobileCss } from "../../../src/companion/mobile-shell.js";
import { companionThemeCss } from "../../../src/companion/theme.js";

it("ships an up-to-date mobile theme", () => {
	const generator = fileURLToPath(new URL("../../../scripts/sync-companion-theme.mjs", import.meta.url));
	expect(() => execFileSync(process.execPath, [generator, "--check"])).not.toThrow();
});

it("provides only the tokens used by the phone, resolved to the default Quarterdeck palette", () => {
	expect(mobileCss.startsWith(companionThemeCss)).toBe(true);
	const rules = mobileCss.slice(companionThemeCss.length);
	const locals = new Set(Array.from(rules.matchAll(/(--[\w-]+)\s*:/g), (match) => match[1]));
	const references = Array.from(rules.matchAll(/var\((--[\w-]+)/g), (match) => match[1]);
	const shipped = new Set(Array.from(companionThemeCss.matchAll(/(--[\w-]+)\s*:/g), (match) => match[1]));
	expect(shipped).toEqual(new Set(references.filter((name) => !locals.has(name))));
	expect(companionThemeCss).not.toMatch(/var\(|data-theme/);
	expect(companionThemeCss).toContain("--color-surface-0: #1F2428;");
	expect(companionThemeCss).toContain("--color-status-green: #3FB950;");
});
