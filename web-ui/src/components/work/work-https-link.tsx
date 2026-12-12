import type { ReactNode } from "react";
import { IntegrationExternalLink } from "@/components/integrations/integration-external-link";
import { safeWorkHttpsUrl } from "@/hooks/work/safe-work-url";

function displayHttpUrl(value: string): string | null {
	try {
		const url = new URL(value);
		return url.protocol === "http:" && !url.username && !url.password ? url.href : null;
	} catch {
		return null;
	}
}

/** Work doesn't open unencrypted provider links, even for a local Jenkins API connection. */
export function WorkHttpsLink({ url, children }: { url: string; children: ReactNode }) {
	const secureUrl = safeWorkHttpsUrl(url);
	if (secureUrl) return <IntegrationExternalLink url={secureUrl}>{children}</IntegrationExternalLink>;
	const httpUrl = displayHttpUrl(url);
	return (
		<span className="block wrap-anywhere text-text-secondary">
			{httpUrl ?? "Link unavailable: the source did not provide a secure URL."}
		</span>
	);
}
