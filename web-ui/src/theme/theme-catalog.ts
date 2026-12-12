export const APP_THEMES = [
	{ id: "quarterdeck", label: "Quarterdeck", description: "The original dark palette (default)." },
	{
		id: "quarterdeck-deep",
		label: "Quarterdeck Deep",
		description: "Quarterdeck colours with darker toolbar chrome and a cooler backdrop.",
	},
	{
		id: "slate",
		label: "Slate",
		description: "Grey-green surfaces with the mockup's deeper shading.",
	},
	{ id: "blue-gray", label: "Blue Gray", description: "Darker blue-gray surfaces with softer blue accents." },
	{ id: "catppuccin-mocha", label: "Catppuccin Mocha", description: "Blue-purple surfaces with lavender accents." },
	{ id: "gruvbox-dark", label: "Gruvbox Dark", description: "Earthy charcoal surfaces with warm amber accents." },
] as const;

export type AppThemeId = (typeof APP_THEMES)[number]["id"];
