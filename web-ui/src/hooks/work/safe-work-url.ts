import type { WorkItem } from "@runtime-contract";

const HTTPS_ONLY_SOURCES: ReadonlySet<WorkItem["source"]> = new Set(["jenkins", "pagerduty", "datadog", "outlook"]);

/** Links from these sources open only over HTTPS (e.g. a local HTTP Jenkins API stays usable but isn't navigable). */
export function workSourceRequiresHttps(source: WorkItem["source"]): boolean {
	return HTTPS_ONLY_SOURCES.has(source);
}

/** Provider-supplied join and verification URLs must be absolute HTTPS URLs without credentials. */
export function safeWorkHttpsUrl(value: string | null): string | null {
	if (!value) return null;
	try {
		const url = new URL(value);
		return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
	} catch {
		return null;
	}
}
