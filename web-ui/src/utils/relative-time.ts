interface RelativeTimeOptions {
	now?: number;
	style?: "ago" | "duration";
}

/** Formats elapsed time since an ISO date or epoch milliseconds in compact units. */
export function formatRelativeTime(
	value: string | number,
	{ now = Date.now(), style = "ago" }: RelativeTimeOptions = {},
): string {
	const start = typeof value === "number" ? value : new Date(value).getTime();
	const minutes = Math.floor((now - start) / 60_000);
	if (minutes < 1) return style === "ago" ? "just now" : "<1m";
	const suffix = style === "ago" ? " ago" : "";
	if (minutes < 60) return `${minutes}m${suffix}`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h${suffix}`;
	const days = Math.floor(hours / 24);
	if (days < 30) return `${days}d${suffix}`;
	const months = Math.floor(days / 30);
	if (months < 12) return `${months}mo${suffix}`;
	return `${Math.floor(months / 12)}y${suffix}`;
}
