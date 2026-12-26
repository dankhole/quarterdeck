import interUrl from "../../web-ui/public/assets/fonts/inter-latin-wght-normal.woff2?inline";

// These documents can't depend on runtime asset delivery, especially during recovery.
export const startupTypography = `@font-face{font-family:"Inter Variable";src:url("${interUrl}") format("woff2");font-weight:100 900;font-display:swap}html{font:350 16px "Segoe UI","Inter Variable",system-ui,sans-serif}h1{font-weight:inherit}`;
