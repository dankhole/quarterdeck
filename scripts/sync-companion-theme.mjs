// The desktop is built by Tailwind; the standalone companion is served as a
// string by the bundled Node runtime, which has no access to renderer source.
import { readFile, writeFile } from "node:fs/promises";

function renderCompanionTheme(source, shell) {
	const stylesheet = source.replace(/\/\*[\s\S]*?\*\//g, "");
	// Read the semantic defaults and the unqualified :root palette, never preset overrides.
	const theme = /^@theme\s*\{([^{}]+)\}/m.exec(stylesheet);
	const palette = /^:root\s*(?:,[^{}]+)?\{([^{}]+)\}/m.exec(stylesheet);
	if (!theme || !palette) throw new Error("Missing default @theme or :root palette in desktop stylesheet.");
	const defaults = new Map();
	for (const block of [theme[1], palette[1]]) {
		for (const [, name, value] of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) defaults.set(name, value.trim());
	}
	function resolve(name, seen = []) {
		const value = defaults.get(name);
		if (!value || seen.includes(name)) throw new Error(`Missing or circular default theme token: ${name}`);
		const resolved = value.replace(/var\((--[\w-]+)\)/g, (_, ref) => resolve(ref, [...seen, name]));
		if (/var\(|[`$\\]/.test(resolved)) throw new Error(`Unsupported companion theme value for ${name}: ${value}`);
		return resolved;
	}
	const tokens = new Set(Array.from(shell.matchAll(/var\((--(?:color|font|radius)-[\w-]+)/g), (match) => match[1]));
	if (!tokens.size) throw new Error("No theme tokens referenced by the companion stylesheet.");
	const css = [...tokens].sort().map((name) => `${name}: ${resolve(name)};`);
	return `// Generated from the default Quarterdeck palette by scripts/sync-companion-theme.mjs.\nexport const companionThemeCss = \`:root {\n${css.join("\n")}\n}\`;\n`;
}

const source = await readFile(new URL("../web-ui/src/styles/theme.css", import.meta.url), "utf8");
const target = new URL("../src/companion/theme.ts", import.meta.url);
const shell = await readFile(new URL("../src/companion/mobile-shell.ts", import.meta.url), "utf8");
const expected = renderCompanionTheme(source, shell);
if (process.argv.includes("--check")) {
	if ((await readFile(target, "utf8")).replaceAll("\r\n", "\n") !== expected) {
		throw new Error("Companion tokens are stale. Run node scripts/sync-companion-theme.mjs.");
	}
} else {
	await writeFile(target, expected);
}
