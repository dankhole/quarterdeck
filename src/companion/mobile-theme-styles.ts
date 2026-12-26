// Hosted CSS ships the same palette and geometry, without Tailwind directives or desktop controls.
export function mobileThemeStyles(source: string): string {
	return source
		.replace(/\/\* BEGIN desktop-only rules \*\/[\s\S]*?\/\* END desktop-only rules \*\//, "")
		.replace(/^@theme(?: static)? \{/gm, ":root {");
}
