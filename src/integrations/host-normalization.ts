export function isIntegrationHostKey(host: string): boolean {
	return host.length <= 255 && /^(?:[a-z0-9._-]+|\[[a-f0-9:]+\])(?::[0-9]+)?$/i.test(host);
}

/** A configured base URL has an explicit scheme. Keep any provider context path. */
export function normalizeIntegrationBaseUrl(input: string): { baseUrl: string; host: string } | null {
	const value = input.trim();
	if (!/^https?:\/\//i.test(value) || /[\\\s?#]/.test(value)) return null;
	const authority = value.slice(value.indexOf("://") + 3).split("/", 1)[0];
	if (!authority || authority.includes("@")) return null;
	try {
		const url = new URL(value);
		const host = url.host.toLowerCase();
		if (!isIntegrationHostKey(host)) return null;
		return { baseUrl: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, host };
	} catch {
		return null;
	}
}

/** Cleartext authentication is allowed only for a local service, never a remote server. */
export function isIntegrationAuthUrlAllowed(baseUrl: string): boolean {
	const url = URL.parse(baseUrl);
	if (url?.protocol === "https:") return true;
	if (url?.protocol !== "http:") return false;
	return url.hostname === "localhost" || url.hostname === "[::1]" || /^127(?:\.[0-9]{1,3}){3}$/.test(url.hostname);
}

/** Credential/link identity includes a non-default port, never a path. */
export function normalizeIntegrationHost(baseUrl: string): string | null {
	return normalizeIntegrationBaseUrl(baseUrl)?.host ?? null;
}
