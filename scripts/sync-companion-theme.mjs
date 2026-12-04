// The desktop is built by Tailwind; the standalone companion is served as a
// string by the bundled Node runtime, which has no access to renderer source.
import { readFile, writeFile } from "node:fs/promises";

function renderCompanionTheme(source) {
	const match = /^@theme\s*\{([^{}]+)\}\s*$/.exec(source.trim());
	if (!match) throw new Error("Expected the desktop theme to contain one token declaration block.");
	const css = match[1]
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.trim()
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (!css.length || !css.every((line) => /^--[\w-]+:\s*[^;`$]+;$/.test(line))) {
		throw new Error("Unsupported desktop theme declaration. Update the companion theme generator.");
	}
	return `// Generated from web-ui/src/styles/theme.css by scripts/sync-companion-theme.mjs.\nexport const companionThemeCss = \`:root {\n${css.join("\n")}\n}\`;\n`;
}

const source = await readFile(new URL("../web-ui/src/styles/theme.css", import.meta.url), "utf8");
const target = new URL("../src/companion/theme.ts", import.meta.url);
const expected = renderCompanionTheme(source);
if (process.argv.includes("--check")) {
	if ((await readFile(target, "utf8")).replaceAll("\r\n", "\n") !== expected) {
		throw new Error("Companion tokens are stale. Run node scripts/sync-companion-theme.mjs.");
	}
} else {
	await writeFile(target, expected);
}
