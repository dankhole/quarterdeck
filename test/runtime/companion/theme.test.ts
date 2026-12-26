import { expect, it } from "vitest";
import { mobileCss } from "../../../src/companion/mobile-shell.js";

it("provides its own phone palette without desktop theme tokens", () => {
	const locals = new Set(Array.from(mobileCss.matchAll(/(--[\w-]+)\s*:/g), (match) => match[1]));
	const references = Array.from(mobileCss.matchAll(/var\((--[\w-]+)/g), (match) => match[1]);
	expect(locals.has("--phone-canvas")).toBe(true);
	expect(references.filter((name) => !locals.has(name))).toEqual([]);
	expect(mobileCss).not.toMatch(/data-theme/);
});
