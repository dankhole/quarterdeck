/** Preset order belongs to the catalog. Only the ID crosses the companion protocol. */
export const APP_THEMES = [
	{ id: "quarterdeck", label: "Quarterdeck", description: "The original dark palette (default)." },
	{ id: "mobile", label: "Mobile", description: "Navy surfaces and mint accents from the phone companion." },
	{ id: "slate", label: "Slate", description: "Deeper grey-green panels and a cool backdrop." },
	{ id: "blue-gray", label: "Blue Gray", description: "Darker blue-gray surfaces with softer blue accents." },
	{ id: "catppuccin-mocha", label: "Catppuccin Mocha", description: "Blue-purple surfaces with lavender accents." },
	{ id: "gruvbox-dark", label: "Gruvbox Dark", description: "Earthy charcoal surfaces with warm amber accents." },
] as const;

export type AppThemeId = (typeof APP_THEMES)[number]["id"];
export const APP_THEME_IDS = APP_THEMES.map(({ id }) => id);
export const DEFAULT_APP_THEME = APP_THEMES[0].id;
