// Match the desktop Lucide glyphs independently of the native control's touch target.
function controlIcon(name: string, size: number, path: string): string {
	return `<svg class="phone-${name}" aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
}

export const mobileChevron = controlIcon("chevron", 12, "m6 9 6 6 6-6");
export const mobileClose = controlIcon("close", 16, "M6 6l12 12M6 18 18 6");
